import "server-only";
import {
  type BackendCapabilities,
  type BackendKind,
  capabilitiesOf,
  backendLabel as coreBackendLabel,
} from "@promptflow/core/backends";

/**
 * Which prompt backend this instance talks to, and what the UI may offer.
 *
 * Selection is env-only so a deployment can switch backends without a code
 * change. Trigger.dev wins when its key is present, because the only reason to
 * set TRIGGERDEV_SECRET_KEY is to use it as the prompt store.
 *
 * Capabilities come from `@promptflow/core` — those are the backend's inherent
 * API limits — and are then narrowed or widened here for things only the web
 * app can do. See `webCapabilities`.
 */
export type Backend = BackendKind;

export type { BackendCapabilities };

export function isTriggerDevConfigured(): boolean {
  return Boolean(process.env.TRIGGERDEV_SECRET_KEY);
}

export function isLangfuseConfigured(): boolean {
  return Boolean(process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY);
}

/** The active backend, or null when nothing is configured. */
export function activeBackend(): Backend | null {
  if (isTriggerDevConfigured()) return "triggerdev";
  if (isLangfuseConfigured()) return "langfuse";
  return null;
}

/**
 * Core capabilities adjusted for what the web app itself can do.
 *
 * Trigger.dev's API has no create or delete, but PromptFlow can still manage
 * prompts by generating and deleting their `prompts.define()` source files for
 * the dev worker to pick up. That needs a writable filesystem and a watching
 * worker, so it is offered in local development only — never on a read-only
 * deploy target. Removing a definition does not deregister the prompt; see
 * `docs/trigger-dev.md`.
 */
function webCapabilities(backend: Backend): BackendCapabilities {
  const base = capabilitiesOf(backend);
  if (backend !== "triggerdev") return base;

  const codegenAvailable = process.env.NODE_ENV === "development";
  return {
    ...base,
    createPrompt: codegenAvailable,
    deletePrompt: codegenAvailable,
    editPrompt: codegenAvailable,
  };
}

export function capabilitiesFor(backend: Backend): BackendCapabilities {
  return webCapabilities(backend);
}

/** Capabilities of the active backend. Everything is off when unconfigured. */
export function activeCapabilities(): BackendCapabilities {
  const backend = activeBackend();
  if (!backend) {
    return {
      createPrompt: false,
      deletePrompt: false,
      editPrompt: false,
      observations: false,
      tags: false,
      chatPrompts: false,
      labels: false,
    };
  }
  return webCapabilities(backend);
}

export function backendLabel(backend: Backend): string {
  return coreBackendLabel(backend);
}

/** Why create/delete are unavailable, for UI tooltips. */
export const TRIGGERDEV_READONLY_REASON =
  "Trigger.dev prompts are defined in code with prompts.define() and versioned on deploy. Its API has no create or delete endpoint.";

/** Why creating is unavailable outside local development. */
export const TRIGGERDEV_CREATE_DEV_ONLY_REASON =
  "Creating a Trigger.dev prompt writes a source file for the dev worker to register, which needs a writable filesystem. Generate it locally and commit the file.";
