/**
 * Prompt backends.
 *
 * PromptFlow talks to a prompt store through `PromptFlowClient`. Two backends
 * implement it and neither is privileged:
 *
 *   - **Langfuse** — prompts are API-managed records. Full CRUD.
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
import { createTriggerDevClient, type TriggerDevConfig } from "./triggerdev";

export type { PromptFlowClient } from "./client";
export { createLangfuseClient, type LangfuseConfig } from "./langfuse";
export { createTriggerDevClient, type TriggerDevConfig } from "./triggerdev";
export type { TriggerDevRunListItem } from "./triggerdev-runs";
export { promptRunTag, runsToObservations } from "./triggerdev-runs";

/** Identifier for a prompt backend. */
export type BackendKind = "langfuse" | "triggerdev";

/** Credentials for one backend, discriminated by `kind`. */
export type BackendConfig =
  | ({ kind: "langfuse" } & LangfuseConfig)
  | ({ kind: "triggerdev" } & TriggerDevConfig);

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
  /** Can a prompt (or version) be deleted through the backend's API? */
  deletePrompt: boolean;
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
}

const CAPABILITIES: Record<BackendKind, BackendCapabilities> = {
  langfuse: {
    createPrompt: true,
    deletePrompt: true,
    editPrompt: true,
    observations: true,
    tags: true,
    chatPrompts: true,
    labels: true,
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
  },
};

export function capabilitiesOf(kind: BackendKind): BackendCapabilities {
  return CAPABILITIES[kind];
}

/** Human-readable backend name, for UI and error messages. */
export function backendLabel(kind: BackendKind): string {
  return kind === "triggerdev" ? "Trigger.dev" : "Langfuse";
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
