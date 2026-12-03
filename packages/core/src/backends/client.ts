/**
 * The contract every prompt backend implements.
 *
 * Backend-neutral on purpose: Langfuse and Trigger.dev are peers behind this
 * interface, and neither one's vocabulary should leak into it. Where a backend
 * cannot support a method it throws a `PromptFlowError` and declares the gap
 * via its capabilities (see `./index`), so callers can hide the affordance
 * rather than discover it by failing.
 */

import type {
  CreatePromptInput,
  ListPromptsFilter,
  Prompt,
  PromptMeta,
  PromptObservation,
} from "../types";

export interface PromptFlowClient {
  /** List prompts (metadata only — no body, no full version history). */
  listPrompts(filter?: ListPromptsFilter): Promise<PromptMeta[]>;

  /**
   * Get a specific prompt version.
   *
   * Resolution order:
   *   - If `version` is given, fetches that exact version.
   *   - Else if `label` is given, fetches the version carrying that label.
   *   - Else defaults to `label: "latest"` (Langfuse auto-applies "latest" to
   *     the most recent version, so this works even for draft-only prompts).
   *
   * Runtime apps that should only pull live prompts must pass
   * `{ label: "production" }` explicitly.
   */
  getPrompt(name: string, opts?: { version?: number; label?: string }): Promise<Prompt>;

  /**
   * Find the first prompt that carries a given tag, returning the production
   * (or labelled) version. Returns `null` if nothing matches.
   */
  getPromptByTag(tag: string): Promise<Prompt | null>;

  /**
   * List prompts matching a comma-separated tag filter (AND semantics).
   * E.g. `listByFilter("voice:greeting,lang:en-GB")`.
   */
  listByFilter(filter: string): Promise<PromptMeta[]>;

  /** Return the name of the connected Langfuse project, or null on failure. */
  getProjectName(): Promise<string | null>;

  /** Create a new prompt or version of an existing prompt. */
  createPrompt(input: CreatePromptInput): Promise<Prompt>;

  /**
   * Delete a prompt or a subset of its versions.
   *
   * - No options → deletes every version under that name.
   * - `{ version: N }` → deletes just that version.
   * - `{ label: "foo" }` → deletes every version carrying that label.
   *
   * Calls Langfuse's `DELETE /api/public/v2/prompts/{name}` directly because
   * the langfuse-js SDK doesn't surface this endpoint yet.
   */
  deletePrompt(name: string, opts?: { version?: number; label?: string }): Promise<void>;

  /**
   * Return the most recent generation observations that used this prompt.
   * Requires that the caller's application instruments traces with the
   * Langfuse SDK and links them to the prompt by name.
   */
  getPromptObservations(name: string, opts?: { limit?: number }): Promise<PromptObservation[]>;
}
