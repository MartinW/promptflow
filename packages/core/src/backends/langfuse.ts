/**
 * PromptFlow client — typed wrapper around the Langfuse SDK.
 *
 * One PromptFlowClient per Langfuse credential pair. Used by the web app
 * (server-side), the CLI, and the MCP server. The wrapper:
 *
 *   1. Adapts Langfuse's loose response types to PromptFlow's narrower types.
 *   2. Maps SDK errors to `PromptFlowError` so callers can branch on `kind`.
 *   3. Adds convenience methods Langfuse doesn't ship (e.g. `getPromptByTag`).
 *
 * The wrapper does NOT cache. Callers (Next.js with `unstable_cache`, the MCP
 * server with its in-process cache) own that policy.
 */

import { Langfuse } from "langfuse";
import { wrapError } from "../errors";
import { matchesFilter } from "../tags";
import type {
  CreatePromptInput,
  ListPromptsFilter,
  Prompt,
  PromptMeta,
  PromptObservation,
} from "../types";
import type { PromptFlowClient } from "./client";

export interface LangfuseConfig {
  publicKey: string;
  secretKey: string;
  /** Defaults to `https://cloud.langfuse.com`. */
  host?: string;
}

export function createLangfuseClient(config: LangfuseConfig): PromptFlowClient {
  const baseUrl = config.host ?? "https://cloud.langfuse.com";
  const sdk = new Langfuse({
    publicKey: config.publicKey,
    secretKey: config.secretKey,
    baseUrl,
  });
  const basicAuth = `Basic ${btoa(`${config.publicKey}:${config.secretKey}`)}`;

  return {
    async listPrompts(filter?: ListPromptsFilter): Promise<PromptMeta[]> {
      try {
        const result = await sdk.api.promptsList({
          name: filter?.name,
          label: filter?.label,
          tag: filter?.tag,
          page: filter?.page,
          limit: filter?.limit,
        });
        return (result.data ?? []) as PromptMeta[];
      } catch (err) {
        throw wrapError(err);
      }
    },

    async getPrompt(name, opts = {}): Promise<Prompt> {
      // When the caller doesn't pin a version or label, prefer the auto-applied
      // `latest` label over Langfuse's server-side default (`production`). This
      // means draft prompts (no production label) are still resolvable by name
      // — important for the editor UI; the live runtime path should pass
      // `{ label: "production" }` explicitly.
      const label = opts.version === undefined && opts.label === undefined ? "latest" : opts.label;
      // Bypass `sdk.api.promptsGet` because the SDK doesn't URL-encode the
      // prompt name — folder-style names like `meditation/evening` get split
      // across path segments and routed to Langfuse's web layer instead of the
      // API, returning HTML 404s. Direct fetch with `encodeURIComponent` works.
      const url = new URL(`/api/public/v2/prompts/${encodeURIComponent(name)}`, baseUrl);
      if (opts.version !== undefined) url.searchParams.set("version", String(opts.version));
      if (label !== undefined) url.searchParams.set("label", label);

      let response: Response;
      try {
        response = await fetch(url, { headers: { Authorization: basicAuth } });
      } catch (err) {
        throw wrapError(err);
      }
      if (!response.ok) throw wrapError(response);
      try {
        return (await response.json()) as Prompt;
      } catch (err) {
        throw wrapError(err);
      }
    },

    async getPromptByTag(tag): Promise<Prompt | null> {
      const matches = await this.listPrompts({ tag, limit: 1 });
      const first = matches[0];
      if (!first) return null;
      return this.getPrompt(first.name);
    },

    async listByFilter(filter): Promise<PromptMeta[]> {
      // Langfuse's `tag` filter takes a single tag, not a list. We fetch a
      // generous page and filter in-process. Acceptable for the projects
      // we expect (low hundreds of prompts).
      const all = await this.listPrompts({ limit: 100 });
      return all.filter((p) => matchesFilter(p.tags, filter));
    },

    async getProjectName(): Promise<string | null> {
      try {
        const result = await sdk.api.projectsGet();
        return result.data?.[0]?.name ?? null;
      } catch {
        return null;
      }
    },

    async createPrompt(input: CreatePromptInput): Promise<Prompt> {
      try {
        // ChatPromptMessage's `type: "chatmessage"` discriminator is optional
        // (Langfuse strips it on read) but required by the SDK on write. We
        // always set it in our save path, so the cast is safe at the boundary.
        const result = await sdk.api.promptsCreate(
          input as unknown as Parameters<typeof sdk.api.promptsCreate>[0],
        );
        return result as unknown as Prompt;
      } catch (err) {
        throw wrapError(err);
      }
    },

    async getPromptObservations(name, opts = {}): Promise<PromptObservation[]> {
      const limit = opts.limit ?? 20;
      const filter = JSON.stringify([
        { type: "string", column: "promptName", operator: "=", value: name },
        { type: "string", column: "type", operator: "=", value: "GENERATION" },
      ]);
      const url = new URL("/api/public/v2/observations", baseUrl);
      url.searchParams.set("fields", "core,usage,prompt,metrics,model");
      url.searchParams.set("limit", String(limit));
      url.searchParams.set("filter", filter);

      let response: Response;
      try {
        response = await fetch(url, { headers: { Authorization: basicAuth } });
      } catch (err) {
        throw wrapError(err);
      }
      if (!response.ok) throw wrapError(response);
      try {
        // `Response.json()` is typed `unknown` under stricter configs (the
        // CLI's), so narrow it before reaching in.
        const data = (await response.json()) as { data?: unknown[] };
        const rows = (data.data ?? []) as Record<string, unknown>[];
        return rows.map((obs) => {
          const usage = obs.usageDetails as Record<string, number> | null | undefined;
          // Langfuse may key this as providedModelName (schema name) or model (column alias)
          const model =
            (obs.providedModelName as string | null | undefined) ??
            (obs.model as string | null | undefined) ??
            null;
          // Cache-read tokens arrive under several key names depending on provider
          // and Langfuse SDK version. Check all known variants.
          const cachedTokens =
            usage?.inputCacheRead ??
            usage?.cache_read_input_tokens ??
            usage?.cacheReadInputTokens ??
            null;
          return {
            id: obs.id as string,
            traceId: obs.traceId as string,
            startTime: obs.startTime as string,
            endTime: (obs.endTime as string | null) ?? null,
            latency: (obs.latency as number | null) ?? null,
            model,
            promptVersion: (obs.promptVersion as number | null) ?? null,
            inputTokens: usage?.input ?? null,
            outputTokens: usage?.output ?? null,
            cachedTokens,
            totalCost: (obs.totalCost as number | null) ?? null,
          };
        });
      } catch (err) {
        throw wrapError(err);
      }
    },

    async deletePrompt(name, opts = {}): Promise<void> {
      // Folder-style names (e.g. `onboarding/welcome-email`) must be URL-encoded
      // so the slashes don't break the path.
      const url = new URL(`/api/public/v2/prompts/${encodeURIComponent(name)}`, baseUrl);
      if (opts.version !== undefined) url.searchParams.set("version", String(opts.version));
      if (opts.label !== undefined) url.searchParams.set("label", opts.label);

      let response: Response;
      try {
        response = await fetch(url, {
          method: "DELETE",
          headers: { Authorization: basicAuth },
        });
      } catch (err) {
        throw wrapError(err);
      }
      if (!response.ok) throw wrapError(response);
    },
  };
}
