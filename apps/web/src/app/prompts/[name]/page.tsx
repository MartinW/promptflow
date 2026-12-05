import {
  extractVariables,
  isPlaceholder,
  type Prompt,
  PromptFlowError,
  type PromptObservation,
} from "@promptflow/core";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DiffViewer } from "@/components/diff-viewer";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import {
  activeBackend,
  type Backend,
  backendLabel,
  capabilitiesFor,
  deleteVerb,
  POSTHOG_ARCHIVE_REASON,
} from "@/lib/backend";
import { getServerClient } from "@/lib/server-client";
import { declaredPromptIds, isOrphan } from "@/lib/triggerdev-orphans";
import { DeleteDialog } from "./delete-dialog";
import { RenameDialog } from "./rename-dialog";
import { TriggerDevRemove } from "./triggerdev-remove";

export const dynamic = "force-dynamic";

interface PageParams {
  name: string;
}

interface PageSearchParams {
  v?: string;
}

export default async function PromptDetailPage({
  params,
  searchParams,
}: {
  params: Promise<PageParams>;
  searchParams: Promise<PageSearchParams>;
}) {
  const backend = activeBackend();
  if (!backend) {
    notFound();
  }
  const capabilities = capabilitiesFor(backend);

  const { name: encodedName } = await params;
  const { v } = await searchParams;
  const name = decodeURIComponent(encodedName);
  const requestedVersion = v ? Number.parseInt(v, 10) : undefined;

  const client = getServerClient();
  let prompt: Prompt;
  try {
    prompt = await client.getPrompt(name, { version: requestedVersion });
  } catch (err) {
    if (err instanceof PromptFlowError && err.kind === "not_found") {
      notFound();
    }
    return <ErrorView name={name} error={err} />;
  }

  const [allVersions, callHistory, declared] = await Promise.all([
    loadAllVersions(name).catch(() => null),
    loadCallHistory(name),
    declaredPromptIds(),
  ]);
  const orphaned = isOrphan(name, declared);
  const versions = allVersions?.versions ?? [prompt.version];
  const aggregateLabels = allVersions?.labels ?? prompt.labels;
  const hasProductionLabel = aggregateLabels.includes("production");
  const variables = prompt.type === "text" ? extractVariables(prompt.prompt) : [];
  const latestVersion = Math.max(...versions);
  const showDiffAgainstLatest = prompt.type === "text" && prompt.version < latestVersion;
  const latestPrompt = showDiffAgainstLatest
    ? await client.getPrompt(name, { version: latestVersion }).catch(() => null)
    : null;

  return (
    <main className="mx-auto max-w-6xl px-6 py-10">
      <nav className="text-sm mb-3">
        <Link href="/prompts" className="text-muted-foreground hover:text-foreground">
          ← All prompts
        </Link>
      </nav>

      <header className="mb-8">
        <div className="flex items-start justify-between gap-4">
          <h1 className="text-2xl font-semibold tracking-tight font-mono break-all">
            {prompt.name}
          </h1>
          <div className="flex items-center gap-2">
            <Link
              href={`/prompts/${encodedName}/play${
                requestedVersion ? `?v=${requestedVersion}` : ""
              }`}
              className={buttonVariants()}
            >
              ▶ Playground
            </Link>
            <Link
              href={`/prompts/${encodedName}/edit${
                requestedVersion ? `?from=${requestedVersion}` : ""
              }`}
              className={buttonVariants({ variant: "outline" })}
            >
              Edit
            </Link>
            {/* Rename forks via createPrompt + deletePrompt, so it needs both.
                Archive counts: PostHog frees the old name once archived. */}
            {capabilities.createPrompt && capabilities.deletePrompt && (
              <RenameDialog
                currentName={name}
                sourceType={prompt.type}
                hasProductionLabel={hasProductionLabel}
              />
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3 mt-3">
          <Badge variant="secondary">v{prompt.version}</Badge>
          <Badge variant="outline">{prompt.type}</Badge>
          {prompt.labels.map((label) => (
            <Badge key={label} variant="default">
              {label}
            </Badge>
          ))}
          {prompt.tags.map((t) => (
            <Link key={t} href={`/prompts?tag=${encodeURIComponent(t)}`}>
              <Badge variant="outline" className="cursor-pointer hover:bg-accent">
                {t}
              </Badge>
            </Link>
          ))}
        </div>
        {prompt.commitMessage ? (
          <p className="text-sm text-muted-foreground mt-3 italic">"{prompt.commitMessage}"</p>
        ) : null}
      </header>

      {orphaned && <OrphanBanner name={name} />}

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_18rem] gap-8">
        <section>
          <h2 className="text-xs uppercase tracking-wide text-muted-foreground mb-2">Body</h2>
          <Card className="p-5">
            {prompt.type === "text" ? (
              <pre className="text-sm font-mono whitespace-pre-wrap leading-6">{prompt.prompt}</pre>
            ) : (
              <ChatBody prompt={prompt} />
            )}
          </Card>

          {variables.length > 0 ? (
            <section className="mt-6">
              <h2 className="text-xs uppercase tracking-wide text-muted-foreground mb-2">
                Variables
              </h2>
              <div className="flex flex-wrap gap-2">
                {variables.map((v) => (
                  <Badge key={v} variant="secondary" className="font-mono">
                    {`{{${v}}}`}
                  </Badge>
                ))}
              </div>
            </section>
          ) : null}

          {prompt.type === "text" && latestPrompt && latestPrompt.type === "text" ? (
            <section className="mt-6">
              <h2 className="text-xs uppercase tracking-wide text-muted-foreground mb-2">
                Diff vs latest (v{latestPrompt.version})
              </h2>
              <DiffViewer
                oldText={prompt.prompt}
                newText={latestPrompt.prompt}
                oldLabel={`v${prompt.version}`}
                newLabel={`v${latestPrompt.version}`}
              />
            </section>
          ) : null}
        </section>

        <aside>
          <h2 className="text-xs uppercase tracking-wide text-muted-foreground mb-2">
            Version history
          </h2>
          <Card className="divide-y divide-border">
            {versions
              .slice()
              .sort((a, b) => b - a)
              .map((version) => {
                const isActive = version === prompt.version;
                return (
                  <Link
                    key={version}
                    href={`/prompts/${encodeURIComponent(name)}?v=${version}`}
                    className={`block px-4 py-3 text-sm hover:bg-accent ${
                      isActive ? "bg-accent/50" : ""
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono">v{version}</span>
                      {isActive && <span className="text-xs text-muted-foreground">viewing</span>}
                    </div>
                  </Link>
                );
              })}
          </Card>
          <Separator className="my-6" />
          <h2 className="text-xs uppercase tracking-wide text-muted-foreground mb-2">Config</h2>
          <Card className="p-3">
            <pre className="text-xs font-mono whitespace-pre-wrap break-all leading-5">
              {JSON.stringify(prompt.config ?? {}, null, 2)}
            </pre>
          </Card>
        </aside>
      </div>

      <CallHistorySection observations={callHistory} backend={backend} />

      {capabilities.deletePrompt && (
        <section className="mt-12 pt-6 border-t border-border">
          <h2 className="text-xs uppercase tracking-wide text-muted-foreground mb-2">
            Danger zone
          </h2>
          <Card className="p-4 flex items-center justify-between gap-4 border-red-500/20">
            {backend === "triggerdev" ? (
              <>
                <div>
                  <p className="text-sm font-medium">Remove from code</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Deletes <code className="font-mono">src/trigger/prompts/{name}.ts</code>. The
                    prompt itself stays registered and resolvable — Trigger.dev has no deregister
                    endpoint and its dashboard has no delete, so the name stays taken.
                  </p>
                </div>
                <TriggerDevRemove name={name} />
              </>
            ) : (
              <>
                <div>
                  <p className="text-sm font-medium">
                    {capabilities.deletePrompt === "archive" ? "Archive" : "Delete"} this prompt
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {capabilities.deletePrompt === "archive" ? (
                      POSTHOG_ARCHIVE_REASON
                    ) : (
                      <>
                        Removes all {versions.length} version{versions.length === 1 ? "" : "s"} from{" "}
                        {backendLabel(backend)}. Can't be undone.
                      </>
                    )}
                  </p>
                </div>
                <DeleteDialog
                  name={name}
                  versionCount={versions.length}
                  hasProductionLabel={hasProductionLabel}
                  verb={deleteVerb(capabilities.deletePrompt) ?? "Delete"}
                  backendName={backendLabel(backend)}
                />
              </>
            )}
          </Card>
        </section>
      )}
    </main>
  );
}

/**
 * Shown when a prompt is registered but no longer declared under src/trigger.
 *
 * Removing a `prompts.define()` call doesn't deregister the prompt, so it keeps
 * resolving — running code can still fetch it even though the definition is
 * gone from the repo. That gap is invisible in the API, hence the banner.
 *
 * There is no known way to remove it: no API endpoint, no effect from the dev
 * worker rebuilding, and the Trigger.dev dashboard offers no delete either.
 * Treat registration as permanent for that environment, and don't send people
 * off to the dashboard for a fix that isn't there.
 */
function OrphanBanner({ name }: { name: string }) {
  return (
    <Card className="px-5 py-4 mb-8 border-amber-500/40 bg-amber-500/5">
      <p className="text-sm font-medium text-amber-700 dark:text-amber-400">
        Orphaned — no definition in code
      </p>
      <p className="text-xs text-amber-700/80 dark:text-amber-400/80 mt-1">
        Nothing under <code className="font-mono">src/trigger</code> declares{" "}
        <code className="font-mono">{name}</code>, but Trigger.dev still has it registered and it
        still resolves — so running code can keep fetching it. There's no way to remove it:
        Trigger.dev has no deregister endpoint and its dashboard has no delete. It will stay in this
        environment, so treat the name as taken and don't rely on it disappearing.
      </p>
    </Card>
  );
}

function ChatBody({ prompt }: { prompt: Extract<Prompt, { type: "chat" }> }) {
  return (
    <div className="space-y-4">
      {prompt.prompt.map((msg, i) => {
        const placeholder = isPlaceholder(msg);
        return (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: chat messages are positional
            key={`${i}-${placeholder ? `placeholder-${msg.name}` : msg.role}`}
          >
            {placeholder ? (
              <Badge variant="outline" className="font-mono">
                {`{{placeholder: ${msg.name}}}`}
              </Badge>
            ) : (
              <div>
                <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground mb-1">
                  {msg.role}
                </div>
                <pre className="text-sm font-mono whitespace-pre-wrap leading-6">{msg.content}</pre>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function ErrorView({ name, error }: { name: string; error: unknown }) {
  const message =
    error instanceof PromptFlowError
      ? `[${error.kind}] ${error.message}`
      : error instanceof Error
        ? error.message
        : String(error);
  return (
    <main className="mx-auto max-w-2xl px-6 py-20">
      <Card className="p-8 space-y-3 border-red-500/30 bg-red-500/5">
        <h1 className="text-lg font-semibold">Couldn't load prompt</h1>
        <p className="text-sm text-muted-foreground font-mono">{name}</p>
        <p className="text-xs text-red-600/80 dark:text-red-400/80 font-mono break-all">
          {message}
        </p>
      </Card>
    </main>
  );
}

/** `PromptObservation` latencies are in seconds; display milliseconds. */
function formatLatency(seconds: number | null): string {
  if (seconds == null) return "—";
  return `${(seconds * 1000).toFixed(0)} ms`;
}

/**
 * Format a USD cost without rounding small amounts to nothing.
 *
 * A single cheap generation costs well under a cent (e.g. $0.0000072), which a
 * fixed 4-decimal format renders as "$0.0000" — indistinguishable from free.
 * Scale the precision to the magnitude instead so the number stays readable
 * and honest.
 */
function formatCost(cost: number | null): string {
  if (cost == null) return "—";
  if (cost === 0) return "$0";
  if (cost >= 0.01) return `$${cost.toFixed(2)}`;
  if (cost >= 0.0001) return `$${cost.toFixed(4)}`;
  // Below a hundredth of a cent, show two significant figures.
  return `$${cost.toPrecision(2)}`;
}

function CallHistorySection({
  observations,
  backend,
}: {
  observations: CallHistory;
  backend: Backend;
}) {

  // Only Trigger.dev wraps a generation in an outer unit of work, so the
  // task-time column would be an empty column anywhere else.
  const showTaskTime = backend === "triggerdev";

  return (
    <section className="mt-12 pt-6 border-t border-border">
      <h2 className="text-xs uppercase tracking-wide text-muted-foreground mb-3">Call history</h2>
      {observations.kind === "unavailable" ? (
        <p className="text-sm text-muted-foreground">{observations.reason}</p>
      ) : observations.observations.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {backend === "triggerdev" ? (
            <>
              No runs for this prompt yet. History is built from Trigger.dev runs tagged by the
              Playground, so it covers runs PromptFlow dispatched — model calls made elsewhere in
              your code won't appear unless they tag their run the same way.
            </>
          ) : backend === "posthog" ? (
            <>
              No generations linked to this prompt yet. Capture{" "}
              <code className="font-mono">$ai_prompt_name</code> and{" "}
              <code className="font-mono">$ai_prompt_version</code> on your{" "}
              <code className="font-mono">$ai_generation</code> events to link them here. Reading
              them also needs the <code className="font-mono">query:read</code> scope on the API
              key, in addition to <code className="font-mono">llm_prompt:read</code>.
            </>
          ) : (
            <>
              No generations linked to this prompt yet. Instrument your app with the Langfuse SDK
              and pass the prompt name to start seeing calls here.
            </>
          )}
        </p>
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/40">
                  <th className="px-4 py-2 text-left text-xs font-medium text-muted-foreground">
                    Time
                  </th>
                  <th className="px-4 py-2 text-left text-xs font-medium text-muted-foreground">
                    Version
                  </th>
                  <th className="px-4 py-2 text-left text-xs font-medium text-muted-foreground">
                    Model
                  </th>
                  {showTaskTime && (
                    <th className="px-4 py-2 text-right text-xs font-medium text-muted-foreground">
                      Task time
                    </th>
                  )}
                  <th className="px-4 py-2 text-right text-xs font-medium text-muted-foreground">
                    Latency
                  </th>
                  <th className="px-4 py-2 text-right text-xs font-medium text-muted-foreground">
                    Tokens (in / out)
                  </th>
                  <th className="px-4 py-2 text-right text-xs font-medium text-muted-foreground">
                    Cached
                  </th>
                  <th className="px-4 py-2 text-right text-xs font-medium text-muted-foreground">
                    Cost
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {observations.observations.map((obs) => (
                  <tr key={obs.id} className="hover:bg-muted/20">
                    <td className="px-4 py-2 font-mono text-xs text-muted-foreground whitespace-nowrap">
                      {new Date(obs.startTime).toLocaleString()}
                    </td>
                    <td className="px-4 py-2 font-mono text-xs">
                      {obs.promptVersion != null ? `v${obs.promptVersion}` : "—"}
                    </td>
                    <td className="px-4 py-2 text-xs text-muted-foreground truncate max-w-[160px]">
                      {obs.model ?? "—"}
                    </td>
                    {showTaskTime && (
                      <td className="px-4 py-2 text-xs text-right tabular-nums text-muted-foreground">
                        {formatLatency(obs.taskLatency ?? null)}
                      </td>
                    )}
                    <td className="px-4 py-2 text-xs text-right tabular-nums">
                      {formatLatency(obs.latency)}
                    </td>
                    <td className="px-4 py-2 text-xs text-right tabular-nums text-muted-foreground">
                      {obs.inputTokens != null || obs.outputTokens != null
                        ? `${obs.inputTokens ?? 0} / ${obs.outputTokens ?? 0}`
                        : "—"}
                    </td>
                    <td className="px-4 py-2 text-xs text-right tabular-nums text-muted-foreground">
                      {obs.cachedTokens != null ? obs.cachedTokens : "—"}
                    </td>
                    <td className="px-4 py-2 text-xs text-right tabular-nums text-muted-foreground">
                      {formatCost(obs.totalCost)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </section>
  );
}

/**
 * Call history, or the reason there isn't any.
 *
 * Distinguishing "no generations yet" from "we couldn't ask" matters: PostHog
 * needs a `query:read` scope on top of `llm_prompt:read`, and swallowing that
 * 403 left the section silently absent with no hint that one scope was the
 * fix. The backend client already produces an actionable message; this keeps it.
 */
type CallHistory =
  | { kind: "ok"; observations: PromptObservation[] }
  | { kind: "unavailable"; reason: string };

async function loadCallHistory(name: string): Promise<CallHistory> {
  try {
    const client = getServerClient();
    return { kind: "ok", observations: await client.getPromptObservations(name, { limit: 20 }) };
  } catch (err) {
    return {
      kind: "unavailable",
      reason:
        err instanceof PromptFlowError
          ? err.message
          : "Couldn't load call history from the prompt backend.",
    };
  }
}

/**
 * Langfuse's `getPrompt` only returns one version at a time. We use the
 * `listPrompts` filter by name to get the array of versions plus the
 * aggregate label set across all of them (used to detect a production
 * label so the rename flow can warn appropriately).
 */
async function loadAllVersions(
  name: string,
): Promise<{ versions: number[]; labels: string[] } | null> {
  try {
    const client = getServerClient();
    const list = await client.listPrompts({ name, limit: 1 });
    const match = list.find((p) => p.name === name);
    return match ? { versions: match.versions, labels: match.labels } : null;
  } catch {
    return null;
  }
}
