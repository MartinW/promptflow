import { existsSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { configure, prompts } from "@trigger.dev/sdk";
import { activeBackend } from "@/lib/backend";
import { getServerClient } from "@/lib/server-client";
import { generatePromptFile, promptFilePathFor, validateSlug } from "@/lib/triggerdev-codegen";

export const dynamic = "force-dynamic";
/** The worker rebuild that registers a new prompt takes ~10s locally. */
export const maxDuration = 60;

const REGISTER_TIMEOUT_MS = 30_000;
const REGISTER_POLL_MS = 1_500;

interface CreateBody {
  name?: string;
  content?: string;
  description?: string;
  model?: string;
}

/**
 * Create a Trigger.dev prompt by generating its `prompts.define()` source file.
 *
 * Trigger.dev has no create API — prompts are declared in code and registered
 * when the project syncs or deploys. So this endpoint writes the source file
 * and waits for the running `trigger.dev dev` worker to pick it up.
 *
 * That only works where the filesystem is writable and a worker is watching,
 * i.e. local development. On a read-only deploy target (Vercel) it returns 501
 * with the generated source for the caller to commit instead — the file has to
 * reach the repo to survive a deploy either way.
 */
export async function POST(req: Request): Promise<Response> {
  if (activeBackend() !== "triggerdev") {
    return json(400, { error: "Trigger.dev is not the active prompt backend" });
  }

  let body: CreateBody;
  try {
    body = (await req.json()) as CreateBody;
  } catch {
    return json(400, { error: "Invalid JSON body" });
  }

  const name = (body.name ?? "").trim();
  const content = body.content ?? "";
  const slugCheck = validateSlug(name);
  if (!slugCheck.ok) {
    return json(400, { error: slugCheck.error });
  }
  if (!content.trim()) {
    return json(400, { error: "Prompt content is required" });
  }

  const relativePath = promptFilePathFor(name);
  const code = generatePromptFile({
    slug: name,
    content,
    description: body.description?.trim() || undefined,
    model: body.model?.trim() || undefined,
  });

  // Reject duplicates up front — writing the file would silently create a new
  // version of an existing prompt rather than a new prompt.
  try {
    const existing = await getServerClient().listPrompts();
    if (existing.some((p) => p.name === name)) {
      return json(409, {
        error: `A prompt named "${name}" already exists`,
        path: relativePath,
        code,
      });
    }
  } catch {
    // Listing is a best-effort guard; fall through to the filesystem check.
  }

  if (process.env.NODE_ENV !== "development") {
    return json(501, {
      error:
        "Prompts can only be generated in local development. Add this file to your repo and deploy to register it.",
      reason: "readonly-filesystem",
      path: relativePath,
      code,
    });
  }

  const absolutePath = path.join(process.cwd(), relativePath);
  if (existsSync(absolutePath)) {
    return json(409, { error: `${relativePath} already exists`, path: relativePath, code });
  }

  try {
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, code, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    return json(500, {
      error: `Could not write ${relativePath}: ${err instanceof Error ? err.message : String(err)}`,
      reason: "write-failed",
      path: relativePath,
      code,
    });
  }

  const registered = await waitForRegistration(name);

  return json(201, {
    ok: true,
    name,
    path: relativePath,
    code,
    registered,
    ...(registered
      ? {}
      : {
          warning:
            "File written, but the prompt has not registered yet. Make sure `trigger.dev dev` is running; it registers on the next rebuild.",
        }),
  });
}

/**
 * Edit a Trigger.dev prompt by rewriting its generated source file.
 *
 * Deliberately NOT an override. Trigger.dev's override API can change a
 * prompt's body, but an override lives in the environment rather than your
 * code, so the next deploy re-registers from `prompts.define()` and the edit
 * disappears. Rewriting the file makes the change permanent and reviewable: it
 * lands in git and the worker registers a new code-sourced version.
 *
 * Only prompts PromptFlow generated can be edited this way — a hand-authored
 * definition may share a file with tasks, and rewriting it wholesale would
 * destroy them. Those return 409 `not-generated`, same as DELETE.
 */
export async function PUT(req: Request): Promise<Response> {
  if (activeBackend() !== "triggerdev") {
    return json(400, { error: "Trigger.dev is not the active prompt backend" });
  }

  let body: CreateBody;
  try {
    body = (await req.json()) as CreateBody;
  } catch {
    return json(400, { error: "Invalid JSON body" });
  }

  const name = (body.name ?? "").trim();
  const content = body.content ?? "";
  const slugCheck = validateSlug(name);
  if (!slugCheck.ok) return json(400, { error: slugCheck.error });
  if (!content.trim()) return json(400, { error: "Prompt content is required" });

  const relativePath = promptFilePathFor(name);
  const code = generatePromptFile({
    slug: name,
    content,
    description: body.description?.trim() || undefined,
    model: body.model?.trim() || undefined,
  });

  if (process.env.NODE_ENV !== "development") {
    return json(501, {
      error: `Prompts can only be edited in local development. Update ${relativePath} in your repo and redeploy.`,
      reason: "readonly-filesystem",
      path: relativePath,
      code,
    });
  }

  const absolutePath = path.join(process.cwd(), relativePath);
  if (!existsSync(absolutePath)) {
    return json(409, {
      error: `No generated file at ${relativePath}. This prompt is defined by hand — edit its prompts.define() call yourself, taking care not to disturb tasks sharing the file.`,
      reason: "not-generated",
      path: relativePath,
      code,
    });
  }

  // An active override shadows the code version at resolve time, so writing the
  // file without clearing it would register the edit and leave it invisible —
  // the prompt would keep resolving to the override. Clear it first so code
  // wins again.
  await clearOverride(name);

  try {
    await writeFile(absolutePath, code, { encoding: "utf8" });
  } catch (err) {
    return json(500, {
      error: `Could not write ${relativePath}: ${err instanceof Error ? err.message : String(err)}`,
      reason: "write-failed",
      path: relativePath,
      code,
    });
  }

  // A rewrite produces a new version rather than a new prompt, so waiting for
  // the slug to appear would pass instantly. Compare the body instead of the
  // version number: version alone is unreliable while an override exists.
  const registered = await waitForContent(name, content);

  return json(200, {
    ok: true,
    name,
    path: relativePath,
    code,
    registered,
    ...(registered
      ? {}
      : {
          warning:
            "File written, but no new version has registered yet. Make sure `trigger.dev dev` is running; it registers on the next rebuild. Commit the file so the edit survives a fresh checkout.",
        }),
  });
}

/**
 * Drop any active override so the code-deployed version is what resolves.
 * Best-effort: no override is the normal case and errors here must not fail
 * an otherwise valid edit.
 */
async function clearOverride(slug: string): Promise<void> {
  const secretKey = process.env.TRIGGERDEV_SECRET_KEY;
  if (!secretKey) return;
  try {
    configure({ secretKey });
    await prompts.removeOverride(slug);
  } catch {
    // No override to remove, or the call failed — either way the write stands.
  }
}

/** Poll until the registered prompt body matches what was written. */
async function waitForContent(slug: string, expected: string): Promise<boolean> {
  const client = getServerClient();
  const deadline = Date.now() + REGISTER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, REGISTER_POLL_MS));
    try {
      const prompt = await client.getPrompt(slug);
      if (prompt.type === "text" && prompt.prompt === expected) return true;
    } catch {
      // keep polling
    }
  }
  return false;
}

/**
 * Remove a Trigger.dev prompt's definition by deleting its generated source
 * file. Per Trigger.dev's docs this is the removal path: "delete its
 * prompts.define() call from your code and redeploy."
 *
 * Two things this deliberately does NOT do:
 *
 *  - It only deletes `src/trigger/prompts/<slug>.ts`, the path PromptFlow
 *    generates. A hand-authored definition can share a file with tasks (e.g.
 *    `src/trigger/greet.ts` holds both `greeting-test` and the `greet` task),
 *    so deleting by search would destroy unrelated code. Those are refused.
 *  - It does not deregister the prompt, and nothing else does either.
 *    Measured against a dev environment: after the file is gone and the worker
 *    rebuilds, the prompt is still listed and still resolves. There is no
 *    deregister endpoint, and the Trigger.dev dashboard has no delete. The
 *    docs point at redeploying, which is unverified here. Treat a registered
 *    prompt as permanent for that environment.
 */
export async function DELETE(req: Request): Promise<Response> {
  if (activeBackend() !== "triggerdev") {
    return json(400, { error: "Trigger.dev is not the active prompt backend" });
  }

  const name = (new URL(req.url).searchParams.get("name") ?? "").trim();
  const slugCheck = validateSlug(name);
  if (!slugCheck.ok) {
    return json(400, { error: slugCheck.error });
  }

  const relativePath = promptFilePathFor(name);

  if (process.env.NODE_ENV !== "development") {
    return json(501, {
      error: `Prompts can only be removed in local development. Delete ${relativePath} from your repo and redeploy.`,
      reason: "readonly-filesystem",
      path: relativePath,
    });
  }

  const absolutePath = path.join(process.cwd(), relativePath);
  if (!existsSync(absolutePath)) {
    return json(409, {
      error: `No generated file at ${relativePath}. This prompt is defined by hand — remove its prompts.define() call yourself, taking care not to delete tasks sharing the file.`,
      reason: "not-generated",
      path: relativePath,
    });
  }

  try {
    await unlink(absolutePath);
  } catch (err) {
    return json(500, {
      error: `Could not delete ${relativePath}: ${err instanceof Error ? err.message : String(err)}`,
      reason: "delete-failed",
      path: relativePath,
    });
  }

  return json(200, {
    ok: true,
    name,
    path: relativePath,
    deregistered: false,
    warning:
      "Definition removed from your code, but the prompt stays registered and resolvable in this environment. Trigger.dev has no deregister endpoint and its dashboard has no delete, so the name stays taken.",
  });
}

/** Poll until the dev worker has rebuilt and registered the new prompt. */
async function waitForRegistration(slug: string): Promise<boolean> {
  const client = getServerClient();
  const deadline = Date.now() + REGISTER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, REGISTER_POLL_MS));
    try {
      const prompts = await client.listPrompts();
      if (prompts.some((p) => p.name === slug)) return true;
    } catch {
      // Keep polling — a transient listing failure isn't terminal.
    }
  }
  return false;
}

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
