import { configure, prompts, runs } from "@trigger.dev/sdk";
import { PromptFlowError, wrapError } from "../errors";
import { matchesFilter } from "../tags";
import type {
  CreatePromptInput,
  ListPromptsFilter,
  Prompt,
  PromptMeta,
  PromptObservation,
  TextPrompt,
} from "../types";
import type { PromptFlowClient } from "./client";
import { promptRunTag, runsToObservations, type TriggerDevRunListItem } from "./triggerdev-runs";

/**
 * PromptFlowClient backed by Trigger.dev's prompt management API.
 *
 * Supports browse, read, override-edit and promote. Create and delete throw —
 * Trigger.dev prompts originate from `prompts.define()` in code and are
 * versioned on deploy, and its API exposes no endpoint for either. See
 * `backend.ts` for the capability flags the UI uses to disable those controls.
 *
 * Two API shapes matter here:
 *   - `prompts.versions(slug)` returns raw `textContent` with `{{vars}}`
 *     intact — this is what read/edit paths need.
 *   - `prompts.resolve(slug, vars)` COMPILES the template and strips any
 *     variable it wasn't given, so it is only safe for execution.
 */

interface TriggerDevVersion {
  version: number;
  labels: string[];
  source: string;
  model: string | null;
  textContent: string;
  commitMessage: string | null;
  createdAt: string;
}

function readonlyError(action: string): PromptFlowError {
  return new PromptFlowError(
    "validation",
    `Trigger.dev prompts cannot be ${action} through the API — they are defined in code with prompts.define() and versioned on deploy.`,
  );
}

function toPrompt(slug: string, v: TriggerDevVersion): TextPrompt {
  return {
    type: "text",
    name: slug,
    version: v.version,
    prompt: v.textContent,
    // Surface the version's default model the same way Langfuse exposes config.
    config: v.model ? { model: v.model } : {},
    labels: v.labels ?? [],
    tags: [],
    commitMessage: v.commitMessage,
  };
}

/**
 * Run an SDK call with its errors mapped to `PromptFlowError`, matching the
 * Langfuse client's contract.
 *
 * This is not cosmetic. Callers branch on `err.kind` — the prompt detail page
 * calls `notFound()` for `"not_found"` — so an unwrapped SDK error makes a
 * missing prompt render a generic "couldn't load" view with HTTP 200 instead
 * of a 404. Trigger.dev throws its own `NotFoundError`, which core's
 * `wrapError` already classifies correctly.
 */
async function wrapped<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw wrapError(err);
  }
}

async function listVersions(slug: string): Promise<TriggerDevVersion[]> {
  const res = await wrapped(() => prompts.versions(slug));
  return (res.data ?? []) as unknown as TriggerDevVersion[];
}

export interface TriggerDevConfig {
  secretKey: string;
  /** Optional project ref, shown in the UI when present. */
  projectRef?: string;
}

export function createTriggerDevClient(config: TriggerDevConfig): PromptFlowClient {
  // The SDK reads TRIGGER_SECRET_KEY from env by hardcoded name; PromptFlow
  // uses TRIGGERDEV_SECRET_KEY, so pass the key explicitly.
  configure({ secretKey: config.secretKey });

  /**
   * Max concurrent version lookups. `prompts.list()` returns only
   * `currentVersion`, so a correct version list costs one request per prompt;
   * this keeps that from becoming a thundering herd on a large project.
   */
  const VERSION_FETCH_CONCURRENCY = 8;

  async function listAll(): Promise<PromptMeta[]> {
    const res = await wrapped(() => prompts.list());
    const entries = res.data ?? [];

    // `currentVersion` is the current CODE version, not the highest — a prompt
    // with an override reports currentVersion=1 while version 2 exists — so
    // neither it nor a 1..currentVersion range gives a correct count. The only
    // accurate source is versions(slug), per prompt.
    const versionsBySlug = new Map<string, TriggerDevVersion[]>();
    for (let i = 0; i < entries.length; i += VERSION_FETCH_CONCURRENCY) {
      const batch = entries.slice(i, i + VERSION_FETCH_CONCURRENCY);
      await Promise.all(
        batch.map(async (p) => {
          try {
            versionsBySlug.set(p.slug, await listVersions(p.slug));
          } catch {
            // One unreadable prompt must not blank the whole list; fall back
            // to what list() told us.
          }
        }),
      );
    }

    return entries.map((p) => {
      const versions = versionsBySlug.get(p.slug);
      const numbers = versions?.length
        ? versions.map((v) => v.version).sort((a, b) => a - b)
        : p.currentVersion
          ? [p.currentVersion]
          : [];
      const labels = versions?.length
        ? [...new Set(versions.flatMap((v) => v.labels ?? []))]
        : p.currentVersion
          ? ["latest"]
          : [];
      return {
        name: p.slug,
        versions: numbers,
        labels,
        tags: p.tags ?? [],
        lastUpdatedAt: p.updatedAt,
        lastConfig: p.defaultModel ? { model: p.defaultModel } : {},
      };
    });
  }

  return {
    async listPrompts(filter?: ListPromptsFilter): Promise<PromptMeta[]> {
      let all = await listAll();
      if (filter?.name) {
        const needle = filter.name.toLowerCase();
        all = all.filter((p) => p.name.toLowerCase().includes(needle));
      }
      if (filter?.tag) {
        all = all.filter((p) => p.tags.includes(filter.tag as string));
      }
      if (filter?.label) {
        all = all.filter((p) => p.labels.includes(filter.label as string));
      }
      return all;
    },

    async getPrompt(name: string, opts?: { version?: number; label?: string }): Promise<Prompt> {
      const versions = await listVersions(name);
      if (versions.length === 0) {
        throw new PromptFlowError("not_found", `Prompt "${name}" has no versions`);
      }
      let match: TriggerDevVersion | undefined;
      if (opts?.version !== undefined) {
        match = versions.find((v) => v.version === opts.version);
      } else if (opts?.label) {
        match = versions.find((v) => v.labels?.includes(opts.label as string));
      } else {
        // Selection order matters, and "current" is NOT the answer. An
        // override is a separate version labelled `override` (source `api`),
        // and it takes priority at resolve time while the code-deployed
        // version keeps `latest`/`current`. Preferring `current` would show a
        // stale body for any prompt that has been edited — measured: an
        // override created v2 while v1 kept ["latest","current"], and
        // resolve() returned v2.
        match =
          versions.find((v) => v.labels?.includes("override")) ??
          versions.find((v) => v.labels?.includes("current")) ??
          versions.find((v) => v.labels?.includes("latest")) ??
          versions.reduce((a, b) => (b.version > a.version ? b : a));
      }
      if (!match) {
        const which =
          opts?.version !== undefined ? `version ${opts.version}` : `label "${opts?.label}"`;
        throw new PromptFlowError("not_found", `Prompt "${name}" has no ${which}`);
      }
      return toPrompt(name, match);
    },

    async getPromptByTag(tag: string): Promise<Prompt | null> {
      // Trigger.dev exposes a tags field but code-defined prompts carry none,
      // and there is no API to set them. Kept functional in case that changes.
      const all = await listAll();
      const hit = all.find((p) => p.tags.includes(tag));
      if (!hit) return null;
      return this.getPrompt(hit.name);
    },

    async listByFilter(filter: string): Promise<PromptMeta[]> {
      const all = await listAll();
      return all.filter((p) => matchesFilter(p.tags, filter));
    },

    async getProjectName(): Promise<string | null> {
      return config.projectRef ?? null;
    },

    /**
     * Not supported here, for either a new prompt or a new version.
     *
     * Trigger.dev has no create endpoint. Its override API can change a
     * prompt's body, but an override is environment-scoped and is NOT in your
     * code — a redeploy re-registers from `prompts.define()` and the edit is
     * gone. Saving a version that silently evaporates is worse than refusing,
     * so edits go through codegen instead: the web app rewrites
     * `src/trigger/prompts/<slug>.ts` and the worker registers a new
     * code-sourced version. See `docs/trigger-dev.md`.
     */
    async createPrompt(_input: CreatePromptInput): Promise<Prompt> {
      throw readonlyError("created or versioned");
    },

    async deletePrompt(_name: string, _opts?: { version?: number; label?: string }): Promise<void> {
      throw readonlyError("deleted");
    },

    async getPromptObservations(
      name: string,
      opts?: { limit?: number },
    ): Promise<PromptObservation[]> {
      // Trigger.dev has no prompt↔generation index, so the call history is
      // reconstructed from runs tagged with this prompt by the Playground.
      // Only runs PromptFlow dispatched carry the tag — a model call made
      // elsewhere in your own code won't appear here unless it tags its run
      // the same way (export: `promptRunTag`).
      //
      // Cost, token usage and model latency come from run metadata written by
      // the task from the AI Gateway response — see triggerdev-runs.ts for why
      // Trigger.dev's own costInCents and durationMs are the wrong sources.
      const res = await wrapped(() =>
        runs.list({ tag: promptRunTag(name), limit: opts?.limit ?? 20 }),
      );
      return runsToObservations(res.data as unknown as TriggerDevRunListItem[]);
    },
  };
}
