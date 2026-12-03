import type { BackendConfig, BackendKind } from "@promptflow/core/backends";

/**
 * Env-var configuration for the MCP server.
 *
 * Read once at startup; mistakes surface as a clear stderr message before the
 * stdio transport hands over control to the client.
 */
export interface ServerConfig {
  /** Ready to hand to `createPromptBackend`. */
  backend: BackendConfig;
  backendKind: BackendKind;
  /** Where prompts live, for logging — a host, or a Trigger.dev project ref. */
  origin: string;
  /** Comma-separated AND filter; only prompts matching every tag are exposed. */
  tagFilter: string | undefined;
  /** Default version label when none is specified by the caller. */
  defaultLabel: string;
  /** Cache TTL in seconds. */
  cacheTtlSec: number;
  /** Optional. Enables the run_prompt tool. */
  openrouterApiKey: string | undefined;
  logLevel: "debug" | "info" | "warn" | "error";
}

export function loadConfig(): ServerConfig {
  const ttl = Number.parseInt(process.env.PROMPTFLOW_CACHE_TTL_SECONDS ?? "300", 10);
  const common = {
    tagFilter: process.env.PROMPTFLOW_TAG_FILTER || undefined,
    defaultLabel: process.env.PROMPTFLOW_LABEL ?? "latest",
    cacheTtlSec: Number.isFinite(ttl) && ttl > 0 ? ttl : 300,
    openrouterApiKey: process.env.OPENROUTER_API_KEY || undefined,
    logLevel: (process.env.PROMPTFLOW_LOG_LEVEL ?? "warn") as ServerConfig["logLevel"],
  };

  // Trigger.dev wins when its key is present, matching the web app and CLI.
  const triggerdevSecretKey = process.env.TRIGGERDEV_SECRET_KEY;
  if (triggerdevSecretKey) {
    const projectRef = process.env.TRIGGERDEV_PROJECT_REF;
    return {
      ...common,
      backendKind: "triggerdev",
      backend: { kind: "triggerdev", secretKey: triggerdevSecretKey, projectRef },
      origin: projectRef ?? "Trigger.dev",
    };
  }

  const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
  const secretKey = process.env.LANGFUSE_SECRET_KEY;
  if (!publicKey || !secretKey) {
    process.stderr.write(
      "promptflow-mcp: set TRIGGERDEV_SECRET_KEY, or LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY.\n",
    );
    process.exit(1);
  }
  const host = process.env.LANGFUSE_HOST ?? "https://cloud.langfuse.com";
  return {
    ...common,
    backendKind: "langfuse",
    backend: { kind: "langfuse", publicKey, secretKey, host },
    origin: host,
  };
}
