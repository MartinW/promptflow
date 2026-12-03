/**
 * @promptflow/core
 *
 * Shared logic for every PromptFlow consumer: web app, CLI, MCP server.
 * Keeps Langfuse-flavoured concerns in one place so behaviour stays consistent
 * across surfaces.
 */

export const PROMPTFLOW_CORE_VERSION = "0.0.0";

// The client interface is a pure type with no runtime imports, so it is safe
// to surface here — consumers type against it without pulling in a backend.
export type { PromptFlowClient } from "./backends/client";

// Backends (Langfuse, Trigger.dev) are NOT re-exported here on purpose.
// They pull in the Langfuse and Trigger.dev SDKs, which are Node-only; a
// client component importing a pure helper such as `extractVariables` from
// this barrel would otherwise drag those SDKs into the browser bundle and fail
// to build. Import them from "@promptflow/core/backends" instead.

export type { PromptFlowErrorKind } from "./errors";
export { PromptFlowError, wrapError } from "./errors";
export type { SSMLValidationResult } from "./ssml";
export { validateSSML } from "./ssml";
export type { Namespace, ParsedTag } from "./tags";
export {
  formatTag,
  inNamespace,
  matchesFilter,
  Namespaces,
  parseTag,
  tagsInNamespace,
} from "./tags";
export type { ValidationIssue, ValidationResult } from "./template";
export {
  extractVariables,
  renderPrompt,
  validatePromptTemplate,
} from "./template";
export type {
  BasePrompt,
  ChatMessage,
  ChatPlaceholder,
  ChatPrompt,
  ChatPromptMessage,
  CreateChatPromptInput,
  CreatePromptInput,
  CreateTextPromptInput,
  ListPromptsFilter,
  Prompt,
  PromptMeta,
  PromptObservation,
  TextPrompt,
} from "./types";
export { isChatMessage, isPlaceholder } from "./types";
