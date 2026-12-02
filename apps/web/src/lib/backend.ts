import "server-only";

/**
 * Which prompt-storage backend this instance talks to.
 *
 * Selected purely from env vars so a deployment can switch backends without a
 * code change. Trigger.dev wins when its key is present, because the only
 * reason to set TRIGGERDEV_SECRET_KEY is to use it as the prompt store.
 */
export type Backend = "triggerdev" | "langfuse";

export interface BackendCapabilities {
  /** Can new prompts be created through the UI? */
  createPrompt: boolean;
  /** Can prompts (or versions) be deleted through the UI? */
  deletePrompt: boolean;
  /** Does the backend record generations against a prompt? */
  observations: boolean;
  /** Does the backend support PromptFlow's `namespace:value` tags? */
  tags: boolean;
  /** Does the backend support chat-shaped (multi-message) prompts? */
  chatPrompts: boolean;
}

const CAPABILITIES: Record<Backend, BackendCapabilities> = {
  langfuse: {
    createPrompt: true,
    deletePrompt: true,
    observations: true,
    tags: true,
    chatPrompts: true,
  },
  // Trigger.dev prompts are declared in code via `prompts.define()` and
  // versioned on deploy. Its management API exposes read, override-edit and
  // promote only — there is no create or delete endpoint, and content is a
  // single text template rather than a message array.
  //
  // `createPrompt` is therefore codegen, not an API call: PromptFlow writes the
  // source file and the running `trigger.dev dev` worker registers it. That
  // needs a writable filesystem and a watching worker, so it is offered in
  // local development only — never on a read-only deploy target.
  triggerdev: {
    createPrompt: process.env.NODE_ENV === "development",
    // Likewise codegen: removal means deleting the generated source file. Note
    // this does NOT deregister the prompt — it stays listed and resolvable,
    // with no endpoint and no dashboard delete to clear it (measured), so the
    // UI must not promise deletion.
    deletePrompt: process.env.NODE_ENV === "development",
    // Call history is reconstructed from Trigger.dev runs tagged by the
    // Playground, so it only covers runs PromptFlow dispatched — not model
    // calls made elsewhere in your code.
    observations: true,
    tags: false,
    chatPrompts: false,
  },
};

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

export function capabilitiesFor(backend: Backend): BackendCapabilities {
  return CAPABILITIES[backend];
}

/** Capabilities of the active backend. Everything is off when unconfigured. */
export function activeCapabilities(): BackendCapabilities {
  const backend = activeBackend();
  if (!backend) {
    return {
      createPrompt: false,
      deletePrompt: false,
      observations: false,
      tags: false,
      chatPrompts: false,
    };
  }
  return CAPABILITIES[backend];
}

export function backendLabel(backend: Backend): string {
  return backend === "triggerdev" ? "Trigger.dev" : "Langfuse";
}

/** Why create/delete are unavailable, for UI tooltips. */
export const TRIGGERDEV_READONLY_REASON =
  "Trigger.dev prompts are defined in code with prompts.define() and versioned on deploy. Its API has no create or delete endpoint.";

/** Why creating is unavailable outside local development. */
export const TRIGGERDEV_CREATE_DEV_ONLY_REASON =
  "Creating a Trigger.dev prompt writes a source file for the dev worker to register, which needs a writable filesystem. Generate it locally and commit the file.";
