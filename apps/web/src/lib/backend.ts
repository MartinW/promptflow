import "server-only";
import {
  type BackendCapabilities,
  type BackendKind,
  capabilitiesOf,
  backendLabel as coreBackendLabel,
  deleteVerb as coreDeleteVerb,
  type DeleteCapability,
} from "@promptflow/core/backends";

/**
 * Which prompt backend this instance talks to, and what the UI may offer.
 *
 * Selection is env-only so a deployment can switch backends without a code
 * change. The order is most-specific-first: setting TRIGGERDEV_SECRET_KEY or
 * POSTHOG_PERSONAL_API_KEY has no purpose other than using that backend as the
 * prompt store, whereas Langfuse keys may already be present for tracing
 * alone, so Langfuse is the fallback rather than the winner.
 *
 * Capabilities come from `@promptflow/core` — those are the backend's inherent
 * API limits — and are then narrowed or widened here for things only the web
 * app can do. See `webCapabilities`.
 */
export type Backend = BackendKind;

export type { BackendCapabilities, DeleteCapability };

export function isTriggerDevConfigured(): boolean {
  return Boolean(process.env.TRIGGERDEV_SECRET_KEY);
}

export function isPostHogConfigured(): boolean {
  // POSTHOG_HOST is required, not optional: PostHog Cloud is region-split, so
  // defaulting would silently query the wrong region and look like an empty
  // project instead of a misconfiguration.
  return Boolean(
    process.env.POSTHOG_PERSONAL_API_KEY &&
      process.env.POSTHOG_PROJECT_ID &&
      process.env.POSTHOG_HOST,
  );
}

export function isLangfuseConfigured(): boolean {
  return Boolean(process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY);
}

/** The active backend, or null when nothing is configured. */
export function activeBackend(): Backend | null {
  if (isTriggerDevConfigured()) return "triggerdev";
  if (isPostHogConfigured()) return "posthog";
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
    // Removing the source file is a real delete of the definition, even though
    // it cannot deregister the prompt — see TRIGGERDEV_REMOVE_REASON.
    deletePrompt: codegenAvailable ? "delete" : false,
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
      nativeComposition: false,
      environments: false,
    };
  }
  return webCapabilities(backend);
}

export function backendLabel(backend: Backend): string {
  return coreBackendLabel(backend);
}

/** "Delete" or "Archive", whichever the active backend actually performs. */
export function deleteVerb(capability: DeleteCapability): "Delete" | "Archive" | null {
  return coreDeleteVerb(capability);
}

/** Why removal on PostHog is reversible, for UI copy. */
export const POSTHOG_ARCHIVE_REASON =
  'PostHog has no delete endpoint. Archiving hides the prompt from active use and blocks fetches by name; it stays visible under "Show archived" and can be restored.';

/** Why create/delete are unavailable, for UI tooltips. */
export const TRIGGERDEV_READONLY_REASON =
  "Trigger.dev prompts are defined in code with prompts.define() and versioned on deploy. Its API has no create or delete endpoint.";

/** Why creating is unavailable outside local development. */
export const TRIGGERDEV_CREATE_DEV_ONLY_REASON =
  "Creating a Trigger.dev prompt writes a source file for the dev worker to register, which needs a writable filesystem. Generate it locally and commit the file.";
