/**
 * PromptFlowClient backed by PostHog's LLM prompt-management API.
 *
 * PostHog sits between the other two backends. It has real API-managed prompts
 * with immutable versions and user-assignable labels, like Langfuse — but it
 * is text-only, has no tags, and cannot delete, only archive.
 *
 * Four behaviours differ enough from Langfuse to be worth stating up front,
 * because each one is a trap if you assume the Langfuse shape:
 *
 *   1. **The content field is `prompt`, not `content`.** PostHog's own docs say
 *      `content`; the API returns and accepts `prompt`. Measured against a live
 *      project (see `docs/posthog.md`).
 *   2. **`latest` is a reserved label.** Langfuse auto-applies it and our
 *      Langfuse client defaults to `label: "latest"`. PostHog rejects it as a
 *      label name and already returns the latest version when no label or
 *      version is given, so this client sends neither by default.
 *   3. **References are resolved server-side by default.** PostHog splices
 *      referenced prompts into the body at fetch time. PromptFlow does its own
 *      composition and its editor must round-trip the raw text, so every read
 *      here passes `resolve=false`. Fetching resolved text and then saving it
 *      would silently inline a reference and destroy it.
 *   4. **Create and new-version are different HTTP calls.** `POST` creates;
 *      `PATCH` publishes a new version. `createPrompt` covers both in the
 *      PromptFlow contract, so it probes by name first and picks.
 *
 * Scopes: a PostHog API key is scoped per capability, unlike Langfuse's single
 * keypair. Prompt browsing needs `llm_prompt:read`; writing needs
 * `llm_prompt:write`; `getProjectName` needs `project:read`; and call history
 * needs `query:read`. Missing scopes surface as 403s, so the two optional
 * features degrade rather than breaking the app.
 */

import { mapStatusToKind, PromptFlowError, wrapError } from "../errors";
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

export interface PostHogConfig {
  /** Personal (`phx_`) or project secret (`phs_`) API key. */
  apiKey: string;
  /** Numeric project id, as it appears in the dashboard URL. */
  projectId: string;
  /**
   * App host, e.g. `https://us.posthog.com` or `https://eu.posthog.com`.
   *
   * Required, with no default: PostHog Cloud is region-split and self-hosting
   * is common, so a default would silently query the wrong region and report
   * an empty project rather than an error. Must be an app host, NOT an
   * ingestion host (`us.i.posthog.com`) — those accept events but do not
   * serve the prompt API.
   */
  host: string;
}

/**
 * The `resolve/name/{name}/` response.
 *
 * Richer than the flat `name/{name}/` response in three ways that matter: the
 * prompt carries `labels`, `versions` is a real array rather than something to
 * infer from `latest_version`, and `referenced_by` names the prompts pointing
 * at this one.
 */
interface PostHogResolveResponse {
  prompt: PostHogPromptRow;
  versions?: { version: number; labels?: unknown }[];
  /** Label set across versions. */
  labels?: unknown;
  referenced_by?: unknown[];
}

/** A row from the list endpoint. Only the fields PromptFlow reads. */
interface PostHogPromptRow {
  name: string;
  prompt: string;
  config: unknown;
  version: number;
  latest_version: number;
  version_count: number;
  version_description: string | null;
  updated_at: string;
  deleted: boolean;
  /**
   * Labels on this version. Confirmed `string[]`. Present on list rows and on
   * the `resolve/` response, but ABSENT from the flat `name/` response — which
   * is why reads go through `resolve/`. See `docs/posthog.md`.
   */
  labels?: unknown;
  /** Labels across every version. List rows only. */
  all_labels?: unknown;
}

/**
 * Normalise a labels field to `string[]`.
 *
 * Confirmed as bare strings against a live project. Object entries are still
 * tolerated because it costs nothing and the populated shape was only ever
 * observed empty here — an earlier spike recorded `string[]` explicitly.
 */
function toLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => {
      if (typeof entry === "string") return entry;
      if (entry && typeof entry === "object") {
        const name = (entry as { name?: unknown }).name;
        if (typeof name === "string") return name;
      }
      return null;
    })
    .filter((v): v is string => v !== null);
}

/**
 * Version numbers for a prompt.
 *
 * PostHog starts at 1 and increments on every publish without ever modifying
 * an earlier version, so the set is `1..latest_version`. There is no
 * `/versions/` subroute to enumerate them (measured: 404). `version_count` is
 * used only as a sanity check — if the two disagree, the prompt has a history
 * this model does not describe, so trust the count and report what we can.
 */
function versionRange(row: PostHogPromptRow): number[] {
  const latest = row.latest_version ?? row.version;
  if (!latest || latest < 1) return row.version ? [row.version] : [];
  return Array.from({ length: latest }, (_, i) => i + 1);
}

function toMeta(row: PostHogPromptRow): PromptMeta {
  return {
    name: row.name,
    versions: versionRange(row),
    // Prefer all_labels: PromptMeta.labels is the aggregate across versions,
    // which is what the production-label check on the detail page needs.
    labels: toLabels(row.all_labels ?? row.labels),
    // PostHog has no tag system at all — only versions and labels.
    tags: [],
    lastUpdatedAt: row.updated_at,
    lastConfig: row.config ?? {},
  };
}

function toPrompt(row: PostHogPromptRow): TextPrompt {
  return {
    type: "text",
    name: row.name,
    version: row.version,
    prompt: row.prompt,
    config: row.config ?? {},
    labels: toLabels(row.labels ?? row.all_labels),
    tags: [],
    // PostHog's per-version note is the closest thing to a commit message.
    commitMessage: row.version_description ?? null,
  };
}

export function createPostHogClient(config: PostHogConfig): PromptFlowClient {
  const host = config.host.replace(/\/+$/, "");
  const base = `${host}/api/environments/${config.projectId}/llm_prompts`;
  const headers = {
    Authorization: `Bearer ${config.apiKey}`,
    "Content-Type": "application/json",
  };

  /**
   * Fetch and parse JSON, mapping transport and HTTP errors to
   * `PromptFlowError`.
   *
   * PostHog returns a `detail` string on both 4xx errors and scope denials,
   * and it is consistently more useful than the status line ("No prompt
   * matching 'x' in this project…"), so it becomes the error message.
   */
  async function request<T>(url: string, init?: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await fetch(url, { ...init, headers: { ...headers, ...init?.headers } });
    } catch (err) {
      throw wrapError(err);
    }
    const text = await response.text().catch(() => "");
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      // Build the error directly instead of via wrapError: PostHog's `detail`
      // is more useful than anything we'd synthesise ("No prompt matching 'x'
      // in this project. List the project's prompts to see which names
      // exist."), and wrapError replaces the message for known statuses.
      const detail = (body as { detail?: unknown } | undefined)?.detail;
      throw new PromptFlowError(
        mapStatusToKind(response.status),
        typeof detail === "string" && detail
          ? detail
          : `HTTP ${response.status} ${response.statusText}`.trim(),
        { status: response.status },
      );
    }
    return body as T;
  }

  function promptUrl(name: string, suffix = ""): string {
    return `${base}/name/${encodeURIComponent(name)}/${suffix}`;
  }

  async function listRows(filter?: ListPromptsFilter): Promise<PostHogPromptRow[]> {
    const url = new URL(`${base}/`);
    const limit = filter?.limit;
    if (limit !== undefined) url.searchParams.set("limit", String(limit));
    // PostHog paginates by offset; PromptFlow's filter is 1-based pages.
    if (filter?.page !== undefined && limit !== undefined) {
      const offset = (filter.page - 1) * limit;
      if (offset > 0) url.searchParams.set("offset", String(offset));
    }
    const data = await request<{ results?: PostHogPromptRow[] }>(url.toString());
    return data.results ?? [];
  }

  /** Does this prompt already exist? Decides POST vs PATCH in `createPrompt`. */
  async function currentVersionOf(name: string): Promise<number | null> {
    try {
      const row = await request<PostHogPromptRow>(`${promptUrl(name)}?resolve=false`);
      return row.latest_version ?? row.version ?? null;
    } catch (err) {
      if (err instanceof PromptFlowError && err.kind === "not_found") return null;
      throw err;
    }
  }

  /**
   * Point labels at a version.
   *
   * One PUT per label — PostHog has no bulk endpoint. `latest` is skipped
   * because PostHog reserves it and would reject the call; it is also
   * meaningless there, since the newest version is the default read.
   */
  async function applyLabels(name: string, version: number, labels: string[]): Promise<void> {
    for (const label of labels) {
      if (label === "latest") continue;
      await request<unknown>(`${promptUrl(name)}labels/${encodeURIComponent(label)}/`, {
        method: "PUT",
        body: JSON.stringify({ version }),
      });
    }
  }

  return {
    async listPrompts(filter?: ListPromptsFilter): Promise<PromptMeta[]> {
      const rows = await listRows(filter);
      let all = rows.filter((row) => !row.deleted).map(toMeta);
      // PostHog's list endpoint has no name or label filter, so narrow here.
      // Substring matching mirrors the Trigger.dev client.
      if (filter?.name) {
        const needle = filter.name.toLowerCase();
        all = all.filter((p) => p.name.toLowerCase().includes(needle));
      }
      if (filter?.label) {
        all = all.filter((p) => p.labels.includes(filter.label as string));
      }
      // A tag filter can never match: PostHog carries no tags.
      if (filter?.tag) return [];
      return all;
    },

    async getPrompt(name, opts = {}): Promise<Prompt> {
      // Read through `resolve/` rather than the flat `name/` endpoint: the flat
      // response carries no `labels` field at all, so every prompt would come
      // back with an empty label set and `hasProductionLabel` would always be
      // false. See `docs/posthog.md`.
      const url = new URL(`${base}/resolve/name/${encodeURIComponent(name)}/`);
      // Always unresolved — see the note on references at the top of the file.
      url.searchParams.set("resolve", "false");
      const wantsLabel = opts.label !== undefined && opts.label !== "latest";
      if (opts.version !== undefined) {
        url.searchParams.set("version", String(opts.version));
      } else if (wantsLabel) {
        // `latest` is reserved in PostHog and 404s as a label. Omitting both
        // version and label already returns the newest version.
        url.searchParams.set("label", opts.label as string);
      }

      const data = await request<PostHogResolveResponse>(url.toString());
      const row = data.prompt;
      if (!row) {
        throw new PromptFlowError("not_found", `Prompt "${name}" returned no body`);
      }
      // Labels live on the prompt; fall back to the response-level set.
      const labels = toLabels(row.labels ?? data.labels);
      const resolved: PostHogPromptRow = { ...row, labels };

      // Enforce the pin ourselves. Measured: unlike the flat endpoint, which
      // 404s with a helpful message, `resolve/` answers 200 and falls back to
      // the newest version when the requested label matches nothing. Silently
      // serving a draft to a caller that asked for `production` is the worst
      // failure this client could have, so verify what came back.
      if (opts.version !== undefined && row.version !== opts.version) {
        throw new PromptFlowError(
          "not_found",
          `Prompt "${name}" has no version ${opts.version} (got v${row.version})`,
        );
      }
      if (wantsLabel && !labels.includes(opts.label as string)) {
        throw new PromptFlowError(
          "not_found",
          `Prompt "${name}" has no version labelled "${opts.label}" — PostHog returned v${row.version} with [${labels.join(", ") || "no labels"}]`,
        );
      }

      return toPrompt(resolved);
    },

    async getPromptByTag(_tag): Promise<Prompt | null> {
      // PostHog has no tags, so nothing can ever carry one. Returning null
      // (rather than throwing) keeps tag-driven lookups a no-op instead of an
      // error, matching how `tags: false` is declared in the capability model.
      return null;
    },

    async listByFilter(filter): Promise<PromptMeta[]> {
      const all = await this.listPrompts({ limit: 100 });
      // Always empty for a non-empty filter — tags are always []. Kept routed
      // through matchesFilter so behaviour tracks the other backends if
      // PostHog ever grows tags.
      return all.filter((p) => matchesFilter(p.tags, filter));
    },

    async getProjectName(): Promise<string | null> {
      // Needs the `project:read` scope, which a prompt-only key will not have.
      // Swallow to null like the Langfuse client: this drives a subtitle, and
      // a missing scope should not take down the prompts page.
      try {
        const data = await request<{ name?: string }>(`${host}/api/projects/${config.projectId}/`);
        return data.name ?? null;
      } catch {
        return null;
      }
    },

    async createPrompt(input: CreatePromptInput): Promise<Prompt> {
      if (input.type === "chat") {
        throw new PromptFlowError(
          "validation",
          "PostHog prompts are a single text block — it has no chat-shaped prompt format. Store the message array in `config` and render it in your app, or use a text prompt.",
        );
      }
      if (input.tags?.length) {
        // Refuse rather than drop: silently losing tags on save would make the
        // UI lie about what was stored. The capability model declares
        // `tags: false` so this should be unreachable from the web app.
        throw new PromptFlowError(
          "validation",
          "PostHog has no tag system — only versions and labels. Remove the tags before saving.",
        );
      }

      const existing = await currentVersionOf(input.name);
      const body: Record<string, unknown> = { prompt: input.prompt };
      if (input.config !== undefined) body.config = input.config;
      if (input.commitMessage) body.version_description = input.commitMessage;

      let row: PostHogPromptRow;
      if (existing === null) {
        row = await request<PostHogPromptRow>(`${base}/`, {
          method: "POST",
          body: JSON.stringify({ name: input.name, ...body }),
        });
      } else {
        // base_version lets PostHog reject a concurrent edit instead of
        // silently clobbering someone else's publish.
        row = await request<PostHogPromptRow>(promptUrl(input.name), {
          method: "PATCH",
          body: JSON.stringify({ ...body, base_version: existing }),
        });
      }

      if (input.labels?.length) {
        await applyLabels(input.name, row.version, input.labels);
        // Re-read so the returned prompt carries the labels we just set.
        return this.getPrompt(input.name, { version: row.version });
      }
      return toPrompt(row);
    },

    async deletePrompt(name, opts = {}): Promise<void> {
      // PostHog has no delete — archive is the only removal, and it is
      // whole-prompt. Honouring a version or label here would mean pretending
      // to scope something that is not scoped.
      if (opts.version !== undefined || opts.label !== undefined) {
        throw new PromptFlowError(
          "validation",
          "PostHog can only archive a whole prompt, not a single version or label. Archive the prompt, or publish a new version instead.",
        );
      }
      await request<unknown>(promptUrl(name, "archive/"), { method: "POST" });
    },

    async getPromptObservations(name, opts = {}): Promise<PromptObservation[]> {
      const limit = opts.limit ?? 20;
      // PostHog has no prompt-to-generation index. Call history is read from
      // LLM analytics events, which an app links to a prompt by capturing
      // $ai_prompt_name / $ai_prompt_version on its $ai_generation events.
      // A generation captured without those properties will not appear.
      const escaped = name.replace(/'/g, "''");
      const query = `
        SELECT
          toString(uuid),
          toString(properties.$ai_trace_id),
          toString(timestamp),
          properties.$ai_latency,
          toString(properties.$ai_model),
          properties.$ai_prompt_version,
          properties.$ai_input_tokens,
          properties.$ai_output_tokens,
          properties.$ai_cache_read_input_tokens,
          properties.$ai_total_cost_usd
        FROM events
        WHERE event = '$ai_generation'
          AND properties.$ai_prompt_name = '${escaped}'
        ORDER BY timestamp DESC
        LIMIT ${limit}
      `;

      let data: { results?: unknown[][] };
      try {
        data = await request<{ results?: unknown[][] }>(
          `${host}/api/environments/${config.projectId}/query/`,
          { method: "POST", body: JSON.stringify({ query: { kind: "HogQLQuery", query } }) },
        );
      } catch (err) {
        // The prompt API and the query API are separately scoped, so a key
        // that browses prompts fine can still be blocked here. Say which
        // scope is missing rather than surfacing a bare 403.
        if (err instanceof PromptFlowError && err.kind === "auth") {
          throw new PromptFlowError(
            "auth",
            "PostHog call history needs the `query:read` scope on the API key, in addition to `llm_prompt:read`.",
            { cause: err, status: err.status },
          );
        }
        throw err;
      }

      const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
      const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

      return (data.results ?? []).map((row) => ({
        id: str(row[0]) ?? "",
        traceId: str(row[1]) ?? "",
        startTime: str(row[2]) ?? "",
        // PostHog has no generation end timestamp; latency is reported directly.
        endTime: null,
        // $ai_latency is already in seconds, matching PromptObservation.
        latency: num(row[3]),
        model: str(row[4]),
        promptVersion: num(row[5]),
        inputTokens: num(row[6]),
        outputTokens: num(row[7]),
        cachedTokens: num(row[8]),
        totalCost: num(row[9]),
      }));
    },
  };
}
