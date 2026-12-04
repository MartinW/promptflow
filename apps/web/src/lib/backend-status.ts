import "server-only";
import { PromptFlowError } from "@promptflow/core";
import { activeBackend, type Backend, backendLabel } from "@/lib/backend";
import { getServerClient } from "@/lib/server-client";

export type BackendStatus =
  | { kind: "unconfigured"; missing: string[] }
  | { kind: "ok"; backend: Backend; label: string; promptCount: number }
  | { kind: "error"; backend: Backend; label: string; message: string };

/**
 * Probe the active prompt backend by listing prompts. Used by the header
 * indicator and by pages that render a setup state when unconfigured.
 */
export async function checkBackend(): Promise<BackendStatus> {
  const backend = activeBackend();
  if (!backend) {
    return {
      kind: "unconfigured",
      missing: [
        "TRIGGERDEV_SECRET_KEY",
        "or POSTHOG_PERSONAL_API_KEY + POSTHOG_PROJECT_ID + POSTHOG_HOST",
        "or LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY",
      ],
    };
  }

  const label = backendLabel(backend);
  try {
    const client = getServerClient();
    const prompts = await client.listPrompts({ limit: 100 });
    return { kind: "ok", backend, label, promptCount: prompts.length };
  } catch (err) {
    const message =
      err instanceof PromptFlowError
        ? `[${err.kind}] ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    return { kind: "error", backend, label, message };
  }
}
