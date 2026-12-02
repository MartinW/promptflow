import "server-only";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { activeBackend } from "@/lib/backend";

/**
 * Detect Trigger.dev prompts that are registered but no longer defined in code.
 *
 * Removing a `prompts.define()` call does not deregister the prompt — measured
 * against a dev environment, it stays listed and still resolves; Trigger.dev
 * only drops it on a full redeploy. Such a prompt is indistinguishable from a
 * live one in the API, so the only way to spot it is to compare the registry
 * against the ids declared in the source tree.
 *
 * Scanning source is only meaningful where the source is the running project,
 * so this is development-only. Anywhere else it reports "unknown" rather than
 * guessing, and the UI stays quiet instead of wrongly accusing a live prompt.
 */

const TRIGGER_DIR = "src/trigger";

/** `id: "slug"` as written by `prompts.define()` (and `task()`). */
const ID_RE = /id\s*:\s*["'`]([^"'`]+)["'`]/g;

async function collectTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectTsFiles(full)));
    } else if (entry.isFile() && /\.(ts|tsx|mts)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Ids declared under `src/trigger`, or null when that can't be determined
 * (not Trigger.dev, not development, or the directory isn't readable).
 */
export async function declaredPromptIds(): Promise<Set<string> | null> {
  if (activeBackend() !== "triggerdev") return null;
  if (process.env.NODE_ENV !== "development") return null;

  try {
    const files = await collectTsFiles(path.join(process.cwd(), TRIGGER_DIR));
    const ids = new Set<string>();
    for (const file of files) {
      const source = await readFile(file, "utf8");
      for (const match of source.matchAll(ID_RE)) {
        ids.add(match[1]);
      }
    }
    return ids;
  } catch {
    return null;
  }
}

/**
 * True when `slug` is registered but absent from the source tree. False when
 * it is defined, and false when orphan state can't be determined — never
 * flag a prompt we aren't sure about.
 */
export function isOrphan(slug: string, declared: Set<string> | null): boolean {
  if (!declared) return false;
  return !declared.has(slug);
}
