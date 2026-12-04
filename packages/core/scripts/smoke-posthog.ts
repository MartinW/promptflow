/**
 * Read-only smoke test for the PostHog backend.
 *
 * Exercises every read path against a real project and reports which optional
 * scopes the key carries. Writes nothing: PostHog cannot delete, only archive,
 * so a create/cleanup cycle would leave permanent litter in the project.
 * Create, PATCH, label and archive remain covered by unit tests only — see
 * `docs/posthog.md` for what that leaves unverified.
 *
 * Run: bun run packages/core/scripts/smoke-posthog.ts
 * Reads POSTHOG_PERSONAL_API_KEY / POSTHOG_PROJECT_ID / POSTHOG_HOST.
 */

import { createPostHogClient } from "../src/backends";
import { PromptFlowError } from "../src/errors";

const apiKey = process.env.POSTHOG_PERSONAL_API_KEY;
const projectId = process.env.POSTHOG_PROJECT_ID;
const host = process.env.POSTHOG_HOST;

if (!apiKey || !projectId || !host) {
  console.error("Missing POSTHOG_PERSONAL_API_KEY / POSTHOG_PROJECT_ID / POSTHOG_HOST");
  process.exit(1);
}

const client = createPostHogClient({ apiKey, projectId, host });
let failures = 0;

function pass(label: string, detail = ""): void {
  console.log(`  ok   ${label}${detail ? ` — ${detail}` : ""}`);
}
function fail(label: string, err: unknown): void {
  failures++;
  const msg = err instanceof PromptFlowError ? `[${err.kind}] ${err.message}` : String(err);
  console.log(`  FAIL ${label} — ${msg}`);
}
/** An optional capability the key may not be scoped for. Not a failure. */
function skip(label: string, why: string): void {
  console.log(`  skip ${label} — ${why}`);
}

console.log(`PostHog smoke — project ${projectId} @ ${host}\n`);

console.log("listPrompts");
const metas = await client.listPrompts({ limit: 100 });
if (metas.length === 0) {
  console.log("  (no prompts in this project — nothing further to check)");
  process.exit(0);
}
pass("returned prompts", `${metas.length} found`);
pass("names", metas.map((m) => m.name).join(", "));

const withVersions = metas.find((m) => m.versions.length > 1) ?? metas[0];
pass(
  "version range",
  `${withVersions.name} -> [${withVersions.versions.join(", ")}] (tags: ${
    withVersions.tags.length === 0 ? "none, as expected" : withVersions.tags.join(",")
  })`,
);

console.log("\ngetPrompt");
try {
  const prompt = await client.getPrompt(withVersions.name);
  if (prompt.type !== "text") throw new Error(`expected a text prompt, got ${prompt.type}`);
  if (typeof prompt.prompt !== "string" || prompt.prompt.length === 0) {
    // The single most likely regression: PostHog's docs call this field
    // `content`, so reading the documented name silently yields undefined.
    throw new Error("body was empty — is the content field still `prompt`?");
  }
  pass("latest version", `v${prompt.version}, ${prompt.prompt.length} chars`);
} catch (err) {
  fail("latest version", err);
}

try {
  const first = await client.getPrompt(withVersions.name, { version: 1 });
  pass("pinned version", `v${first.version}`);
} catch (err) {
  fail("pinned version", err);
}

try {
  await client.getPrompt("promptflow-smoke-definitely-absent");
  fail("missing prompt 404s", new Error("expected a not_found error, got a prompt"));
} catch (err) {
  if (err instanceof PromptFlowError && err.kind === "not_found") {
    pass("missing prompt 404s", err.message);
  } else {
    fail("missing prompt 404s", err);
  }
}

console.log("\nno-tag behaviour");
try {
  const byTag = await client.getPromptByTag("voice:greeting");
  byTag === null
    ? pass("getPromptByTag returns null", "PostHog has no tags")
    : fail("getPromptByTag returns null", new Error("expected null"));
} catch (err) {
  fail("getPromptByTag returns null", err);
}

console.log("\noptional scopes");
const name = await client.getProjectName();
name
  ? pass("getProjectName (project:read)", name)
  : skip("getProjectName (project:read)", "no project:read scope — header falls back to 'PostHog'");

try {
  const obs = await client.getPromptObservations(withVersions.name, { limit: 5 });
  pass("getPromptObservations (query:read)", `${obs.length} generation(s)`);
} catch (err) {
  if (err instanceof PromptFlowError && err.kind === "auth") {
    skip("getPromptObservations (query:read)", err.message);
  } else {
    fail("getPromptObservations (query:read)", err);
  }
}

console.log(failures === 0 ? "\nAll read paths OK." : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
