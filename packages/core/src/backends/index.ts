/**
 * Prompt backends.
 *
 * PromptFlow talks to a prompt store through `PromptFlowClient`. Three backends
 * implement it and none is privileged:
 *
 *   - **Langfuse** — prompts are API-managed records. Full CRUD.
 *   - **PostHog** — prompts are API-managed records too, but text-only, with no
 *     tags, and archive instead of delete. Resolves prompt references itself.
 *   - **Trigger.dev** — prompts are code artifacts declared with
 *     `prompts.define()` and registered on deploy. Read, override-edit and
 *     promote only; its API has no create or delete.
 *
 * Because the backends genuinely differ, the interface alone isn't enough: a
 * caller needs to know what will work before offering it. `capabilitiesOf()`
 * answers that, so a UI can disable a control instead of letting the user
 * discover the gap by hitting an error.
 */

import { PromptFlowError } from "../errors";
import type { PromptFlowClient } from "./client";
import { createLangfuseClient, type LangfuseConfig } from "./langfuse";
import { createPostHogClient, type PostHogConfig } from "./posthog";
import { createTriggerDevClient, type TriggerDevConfig } from "./triggerdev";

export type { PromptFlowClient } from "./client";
export { createLangfuseClient, type LangfuseConfig } from "./langfuse";
export { createPostHogClient, type PostHogConfig } from "./posthog";
export { createTriggerDevClient, type TriggerDevConfig } from "./triggerdev";
export type { TriggerDevRunListItem } from "./triggerdev-runs";
export { promptRunTag, runsToObservations } from "./triggerdev-runs";

/** Identifier for a prompt backend. */
export type BackendKind = "langfuse" | "posthog" | "triggerdev";

/** Credentials for one backend, discriminated by `kind`. */
export type BackendConfig =
  | ({ kind: "langfuse" } & LangfuseConfig)
  | ({ kind: "posthog" } & PostHogConfig)
  | ({ kind: "triggerdev" } & TriggerDevConfig);

/**
 * How thoroughly a backend can remove a prompt.
 *
 * Three states rather than a boolean, because the three backends genuinely
 * sit in three places and a boolean has to lie about one of them: folding
 * `"archive"` into `false` hides a removal PostHog can actually perform,
 * while folding it into `true` labels an archive button "delete permanently".
 *
 * `false` is falsy and the strings are truthy, so an existing
 * `if (capabilities.deletePrompt)` gate still reads correctly — only copy that
 * names the operation needs to branch on the value.
 */
export type DeleteCapability =
  /** Gone for good, optionally one version or label at a time. */
  | "delete"
  /** Hidden from active use and restorable; always whole-prompt. */
  | "archive"
  /** No removal of any kind. */
  | false;

/**
 * What a backend can actually do.
 *
 * These are the *inherent* limits of the backend's API. A consumer may narrow
 * them further for its own reasons — the web app, for instance, can create and
 * remove Trigger.dev prompts by generating source files, but only where it has
 * a writable filesystem, so it layers that on top rather than it being claimed
 * here.
 */
export interface BackendCapabilities {
  /** Can a prompt be created through the backend's API? */
  createPrompt: boolean;
  /** How, if at all, can a prompt be removed? */
  deletePrompt: DeleteCapability;
  /**
   * Can an existing prompt's body be changed durably? Trigger.dev's override
   * API can change it, but an override is environment-scoped and lost on the
   * next deploy, so that does not count as an edit.
   */
  editPrompt: boolean;
  /** Does the backend record generations against a prompt? */
  observations: boolean;
  /** Does the backend support PromptFlow's `namespace:value` tags? */
  tags: boolean;
  /** Does the backend support chat-shaped (multi-message) prompts? */
  chatPrompts: boolean;
  /** Can prompt versions carry labels such as `production`? */
  labels: boolean;
  /**
   * Does the backend resolve prompt-to-prompt references itself?
   *
   * PromptFlow has always composed prompts client-side, which works on any
   * backend. PostHog also splices references in server-side at fetch time, so
   * there the two mechanisms overlap and a caller has to decide which one owns
   * resolution. The flag exists so that decision can be made explicitly
   * instead of both layers silently running.
   */
  nativeComposition: boolean;
  /**
   * Does the backend scope prompts by environment (dev/staging/prod)?
   *
   * Descriptive only. PromptFlow folds an environment into the credentials it
   * is given — a staging key and a production key are two separate
   * configurations — so this does not imply an environment switcher.
   */
  environments: boolean;
}

const CAPABILITIES: Record<BackendKind, BackendCapabilities> = {
  langfuse: {
    createPrompt: true,
    deletePrompt: "delete",
    editPrompt: true,
    observations: true,
    tags: true,
    chatPrompts: true,
    labels: true,
    // PromptFlow's own `@@@langfusePrompt:...@@@` convention is resolved by
    // PromptFlow, not by Langfuse. The name is historical.
    nativeComposition: false,
    environments: false,
  },
  posthog: {
    createPrompt: true,
    // No delete endpoint exists; archive hides a prompt and is restorable.
    deletePrompt: "archive",
    editPrompt: true,
    // Via LLM analytics events, and only for generations the calling app tags
    // with $ai_prompt_name. Needs the `query:read` scope as well.
    observations: true,
    // Only versions and labels — there is no tag or categorisation system.
    tags: false,
    // A prompt is a single text block. A messages array can live in `config`,
    // but PostHog does not treat it as prompt content.
    chatPrompts: false,
    labels: true,
    // `@@@prompt:name=x|label=y@@@`, spliced in server-side at fetch time,
    // one level deep and capped at 20 references per prompt.
    nativeComposition: true,
    environments: true,
  },
  triggerdev: {
    // No create, delete or durable-edit endpoint exists — prompts come from
    // code + deploy. Overrides can change a body but do not survive a deploy.
    createPrompt: false,
    deletePrompt: false,
    editPrompt: false,
    // No prompt↔generation index; history is reconstructed from tagged runs.
    observations: true,
    // The tags field exists but code-defined prompts carry none and there is
    // no API to set them.
    tags: false,
    // Prompt content is a single text template.
    chatPrompts: false,
    // Versions carry `latest`/`current`, but they aren't user-assignable.
    labels: false,
    nativeComposition: false,
    environments: true,
  },
};

export function capabilitiesOf(kind: BackendKind): BackendCapabilities {
  return CAPABILITIES[kind];
}

/** Human-readable backend name, for UI and error messages. */
export function backendLabel(kind: BackendKind): string {
  switch (kind) {
    case "triggerdev":
      return "Trigger.dev";
    case "posthog":
      return "PostHog";
    default:
      return "Langfuse";
  }
}

/**
 * The verb for a backend's removal operation, for buttons and confirmations.
 *
 * Copy that says "Delete" over an archive endpoint is the exact mislabelling
 * `DeleteCapability` exists to prevent, so the word comes from the capability.
 */
export function deleteVerb(capability: DeleteCapability): "Delete" | "Archive" | null {
  if (capability === "delete") return "Delete";
  if (capability === "archive") return "Archive";
  return null;
}

/**
 * Build a client for the given backend.
 *
 * Prefer this over the per-backend factories so callers stay backend-agnostic
 * and gain new backends without changing shape.
 */
export function createPromptBackend(config: BackendConfig): PromptFlowClient {
  switch (config.kind) {
    case "langfuse":
      return createLangfuseClient(config);
    case "posthog":
      return createPostHogClient(config);
    case "triggerdev":
      return createTriggerDevClient(config);
    default: {
      // Exhaustiveness guard: a new BackendKind without a case fails to
      // compile here rather than silently returning undefined at runtime.
      const unreachable: never = config;
      throw new PromptFlowError(
        "validation",
        `Unknown prompt backend: ${JSON.stringify(unreachable)}`,
      );
    }
  }
}

/**
 * @deprecated Use `createPromptBackend({ kind: "langfuse", ... })` or
 * `createLangfuseClient`. Kept because this was the only factory before
 * Trigger.dev became a second backend.
 */
export type ClientConfig = LangfuseConfig;

/** @deprecated See `ClientConfig`. */
export function createClient(config: ClientConfig): PromptFlowClient {
  return createLangfuseClient(config);
}
