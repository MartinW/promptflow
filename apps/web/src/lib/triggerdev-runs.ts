import type { PromptObservation } from "@promptflow/core";

/**
 * Mapping Trigger.dev runs onto PromptFlow's call history.
 *
 * Trigger.dev has no prompt↔generation index of its own — runs are the only
 * record of a prompt being used. So the Playground stamps each run it
 * dispatches with a `prompt:<slug>` tag, and the history for a prompt is
 * `runs.list({ tag })` filtered by that tag.
 *
 * `runs.list()` returns `metadata`, `tags`, `costInCents` and `durationMs`,
 * but NOT `payload` or `output`. Everything the history displays therefore has
 * to be mirrored into run metadata when the run is triggered (prompt name,
 * version, model) or while it executes (token usage) — otherwise building this
 * view would need a `runs.retrieve()` per row.
 */

/** Tag prefix for runs that used a prompt. Keep in sync with both sides. */
const PROMPT_TAG_PREFIX = "prompt:";

/** Trigger.dev caps a tag at 128 characters. */
const MAX_TAG_LENGTH = 128;

export function promptRunTag(slug: string): string {
  return `${PROMPT_TAG_PREFIX}${slug}`.slice(0, MAX_TAG_LENGTH);
}

interface TriggerDevRunUsage {
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  total_tokens?: number | null;
  cached_tokens?: number | null;
}

/** The subset of a `runs.list()` item this mapping needs. */
export interface TriggerDevRunListItem {
  id: string;
  createdAt: Date | string;
  startedAt?: Date | string;
  finishedAt?: Date | string;
  durationMs?: number;
  costInCents?: number;
  metadata?: Record<string, unknown>;
}

function toIso(value: Date | string | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** First available millisecond value, converted to seconds. */
function pickLatencySeconds(...candidatesMs: unknown[]): number | null {
  for (const candidate of candidatesMs) {
    const ms = numberOrNull(candidate);
    if (ms != null) return ms / 1000;
  }
  return null;
}

/**
 * Map runs to `PromptObservation`s so the existing call-history table renders
 * unchanged. Fields Trigger.dev has no equivalent for are null rather than
 * invented: there is no separate trace id (the run *is* the trace) and no
 * cached-token count.
 */
export function runsToObservations(runs: TriggerDevRunListItem[]): PromptObservation[] {
  return runs.map((run) => {
    const meta = run.metadata ?? {};
    const usage = (meta.usage ?? {}) as TriggerDevRunUsage;
    const startTime = toIso(run.startedAt) ?? toIso(run.createdAt);

    return {
      id: run.id,
      // A Trigger.dev run has no distinct trace id; the run id is the handle
      // you'd use to look it up in the dashboard.
      traceId: run.id,
      startTime: startTime ?? new Date(0).toISOString(),
      endTime: toIso(run.finishedAt),
      // PromptObservation.latency is in SECONDS (Langfuse's unit, which the
      // call-history table multiplies by 1000 to display), so millisecond
      // sources must be divided by 1000.
      //
      // The model call itself, captured from the AI Gateway by the task.
      // Deliberately does NOT fall back to run.durationMs: that is the whole
      // task, it is reported separately as taskLatency, and substituting it
      // here would both duplicate that column and overstate the generation.
      // Runs predating the capture show no model latency, which is honest.
      latency: pickLatencySeconds(meta.modelLatencyMs),
      // The whole task: worker start, the model call, metadata writes. Shown
      // alongside latency so the overhead Trigger.dev adds is visible rather
      // than conflated with the generation.
      taskLatency: pickLatencySeconds(run.durationMs),
      model: typeof meta.model === "string" ? meta.model : null,
      promptVersion: numberOrNull(meta.promptVersion),
      inputTokens: numberOrNull(usage.prompt_tokens),
      outputTokens: numberOrNull(usage.completion_tokens),
      cachedTokens: numberOrNull(usage.cached_tokens),
      // Inference spend in USD, captured from the AI Gateway by the task.
      // Deliberately NOT run.costInCents — that is Trigger.dev compute, which
      // would show the wrong number in a column labelled cost.
      totalCost: numberOrNull(meta.inferenceCostUsd),
    };
  });
}
