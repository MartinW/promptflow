import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BackendConfig, BackendKind } from "@promptflow/core/backends";

/**
 * On-disk CLI config — credentials for either prompt backend.
 *
 * Stored at ~/.promptflow/config.json. Env vars take precedence over file
 * values; the file is the fallback for "I'm just working from this laptop"
 * usage.
 */
export interface CliConfig {
  langfusePublicKey?: string;
  langfuseSecretKey?: string;
  langfuseHost?: string;
  triggerdevSecretKey?: string;
  triggerdevProjectRef?: string;
  openrouterApiKey?: string;
}

export function configPath(): string {
  return join(homedir(), ".promptflow", "config.json");
}

export function readConfig(): CliConfig {
  const path = configPath();
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as CliConfig;
  } catch {
    return {};
  }
}

export function writeConfig(next: CliConfig): void {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(next, null, 2), { mode: 0o600 });
}

/**
 * Resolve effective credentials, env-var-first.
 *
 * Trigger.dev wins when its key is present, matching the web app: the only
 * reason to set TRIGGERDEV_SECRET_KEY is to use it as the prompt store.
 *
 * Returns a missing-keys list when nothing is configured so callers can print
 * clear "run promptflow auth" guidance instead of a generic 401.
 */
export interface ResolvedCreds {
  /** Ready to hand to `createPromptBackend`. */
  backend: BackendConfig;
  kind: BackendKind;
  /** Where prompts live, for display — a host, or a Trigger.dev project ref. */
  origin: string;
  openrouterApiKey?: string;
}

export type ResolveResult = { ok: true; creds: ResolvedCreds } | { ok: false; missing: string[] };

export function resolveCreds(): ResolveResult {
  const file = readConfig();
  const openrouterApiKey = process.env.OPENROUTER_API_KEY ?? file.openrouterApiKey;

  const triggerdevSecretKey = process.env.TRIGGERDEV_SECRET_KEY ?? file.triggerdevSecretKey;
  if (triggerdevSecretKey) {
    const projectRef = process.env.TRIGGERDEV_PROJECT_REF ?? file.triggerdevProjectRef;
    return {
      ok: true,
      creds: {
        kind: "triggerdev",
        backend: { kind: "triggerdev", secretKey: triggerdevSecretKey, projectRef },
        origin: projectRef ?? "Trigger.dev",
        openrouterApiKey,
      },
    };
  }

  const publicKey = process.env.LANGFUSE_PUBLIC_KEY ?? file.langfusePublicKey;
  const secretKey = process.env.LANGFUSE_SECRET_KEY ?? file.langfuseSecretKey;
  const host = process.env.LANGFUSE_HOST ?? file.langfuseHost ?? "https://cloud.langfuse.com";

  if (!publicKey || !secretKey) {
    const missing: string[] = [];
    if (!publicKey) missing.push("LANGFUSE_PUBLIC_KEY");
    if (!secretKey) missing.push("LANGFUSE_SECRET_KEY");
    missing.push("or TRIGGERDEV_SECRET_KEY");
    return { ok: false, missing };
  }
  return {
    ok: true,
    creds: {
      kind: "langfuse",
      backend: { kind: "langfuse", publicKey, secretKey, host },
      origin: host,
      openrouterApiKey,
    },
  };
}
