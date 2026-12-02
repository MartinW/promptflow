import "server-only";
import { createClient, type PromptFlowClient } from "@promptflow/core";
import { activeBackend, isLangfuseConfigured as langfuseConfigured } from "@/lib/backend";
import { createTriggerDevClient } from "@/lib/triggerdev-client";

let cached: PromptFlowClient | null = null;

/**
 * Server-side PromptFlow client for the active prompt backend.
 *
 * Backend is chosen from env vars (see `backend.ts`): Trigger.dev when
 * TRIGGERDEV_SECRET_KEY is set, otherwise Langfuse. Reuses a single client
 * across requests. Throws if nothing is configured; pages that may run
 * unconfigured should check `activeBackend()` first to render a setup state.
 */
export function getServerClient(): PromptFlowClient {
  if (cached) return cached;

  const backend = activeBackend();

  if (backend === "triggerdev") {
    const secretKey = process.env.TRIGGERDEV_SECRET_KEY;
    if (!secretKey) {
      throw new Error("Trigger.dev not configured: set TRIGGERDEV_SECRET_KEY");
    }
    cached = createTriggerDevClient({
      secretKey,
      projectRef: process.env.TRIGGERDEV_PROJECT_REF,
    });
    return cached;
  }

  if (backend === "langfuse") {
    const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
    const secretKey = process.env.LANGFUSE_SECRET_KEY;
    if (!publicKey || !secretKey) {
      throw new Error("Langfuse not configured: set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY");
    }
    cached = createClient({
      publicKey,
      secretKey,
      host:
        process.env.LANGFUSE_BASE_URL ?? process.env.LANGFUSE_HOST ?? "https://cloud.langfuse.com",
    });
    return cached;
  }

  throw new Error(
    "No prompt backend configured: set TRIGGERDEV_SECRET_KEY, or LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY",
  );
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
