import "server-only";
import { type BackendKind, createPromptBackend, type PromptFlowClient } from "@promptflow/core/backends";
import { activeBackend, isLangfuseConfigured as langfuseConfigured } from "@/lib/backend";

/**
 * Server-side client for the active prompt backend.
 *
 * Backend is chosen from env vars (see `backend.ts`). Clients are cached per
 * backend rather than globally — a single slot would hand back the wrong
 * backend's client if selection ever became per-request.
 */
const cache = new Map<BackendKind, PromptFlowClient>();

export function getServerClient(): PromptFlowClient {
  const backend = activeBackend();
  if (!backend) {
    throw new Error(
      "No prompt backend configured: set TRIGGERDEV_SECRET_KEY, or LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY",
    );
  }

  const existing = cache.get(backend);
  if (existing) return existing;

  const client = createPromptBackend(configFor(backend));
  cache.set(backend, client);
  return client;
}

function configFor(backend: BackendKind) {
  if (backend === "triggerdev") {
    const secretKey = process.env.TRIGGERDEV_SECRET_KEY;
    if (!secretKey) {
      throw new Error("Trigger.dev not configured: set TRIGGERDEV_SECRET_KEY");
    }
    return {
      kind: "triggerdev" as const,
      secretKey,
      projectRef: process.env.TRIGGERDEV_PROJECT_REF,
    };
  }

  const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
  const secretKey = process.env.LANGFUSE_SECRET_KEY;
  if (!publicKey || !secretKey) {
    throw new Error("Langfuse not configured: set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY");
  }
  return {
    kind: "langfuse" as const,
    publicKey,
    secretKey,
    host:
      process.env.LANGFUSE_BASE_URL ?? process.env.LANGFUSE_HOST ?? "https://cloud.langfuse.com",
  };
}

/** True when any prompt backend is configured (Trigger.dev or Langfuse). */
export function isBackendConfigured(): boolean {
  return activeBackend() !== null;
}

/**
 * Langfuse specifically. Use this only for Langfuse-only concerns such as
 * trace/observation instrumentation — gate prompt UI on
 * `isBackendConfigured()` so it works under either backend.
 */
export function isLangfuseConfigured(): boolean {
  return langfuseConfigured();
}
