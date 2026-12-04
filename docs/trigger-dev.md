# Trigger.dev backend — notes and findings

PromptFlow can use Trigger.dev as its prompt backend instead of Langfuse or
PostHog, and can route Playground generation through a Trigger.dev task.
(PostHog's equivalent write-up is [docs/posthog.md](posthog.md).) This document
records how that works and — more importantly — the platform behaviours we
verified by experiment, several of which differ from the official docs.

Everything under "Verified" was measured against a real dev environment
(`proj_vwsxwoxjqxdzmddiuzgi`, Dec 2026, SDK `4.9.0`). Anything we could not
confirm is listed separately as unverified; please don't promote it to fact
without testing.

## Mental model

Trigger.dev prompts are **code artifacts, not records**. You declare one with
`prompts.define()` in a file under `src/trigger/`, and it is registered when the
project syncs (the `trigger.dev dev` worker rebuilding) or deploys. The
management API can then read, override and promote it — but it cannot create or
delete one.

This is the opposite of Langfuse, where prompts are API-managed records and
PromptFlow is purely an editor in front of them. The consequence runs through
the whole integration: PromptFlow's Trigger.dev support is part API client,
part code generator.

## Capability matrix

| Capability | Trigger.dev | How |
| --- | --- | --- |
| List prompts | yes | `prompts.list()` |
| Read prompt + version history | yes | `prompts.versions(slug)` |
| Resolve for execution | yes | `prompts.resolve(slug, vars)` |
| Edit content/model | yes | `prompts.createOverride` / `updateOverride` |
| Promote a version | yes | `prompts.promote(slug, version)` |
| Create a prompt | **no API** | code + sync/deploy only |
| Delete a prompt | **none at all** | no API, no dashboard delete |
| Tags | no | field exists, always empty, unsettable |
| Chat/multi-message prompts | no | content is a single text template |
| Call history for a prompt | partial | no native index; rebuilt from tagged runs |

The full SDK surface is `resolve`, `list`, `versions`, `promote`,
`createOverride`, `updateOverride`, `removeOverride`, `reactivateOverride`
(see `@trigger.dev/sdk/.../promptManagement.d.ts`). Note that `createOverride`
reads like a create but is not one — see below.

## Verified findings

### There is no create-by-API

`createOverride` only attaches an override to a prompt that already exists.
Called with a slug that doesn't exist it fails:

```
prompts.createOverride("probe-created-1796200071327", { textContent: "..." })
-> [FAIL] Prompt not found
```

So "create" must go through code. PromptFlow does this by generating the source
file (`src/lib/triggerdev-codegen.ts`) and letting the dev worker register it.

### `resolve()` destroys the template; `versions()` preserves it

`resolve()` compiles the template and **silently strips any variable it wasn't
given** — it is only safe for execution, never for reading or editing:

```
resolve("greeting-test")            -> "Say hello to  in a friendly, concise way."
versions("greeting-test")[0]        -> "Say hello to {{name}} in a friendly, concise way."
```

`src/lib/triggerdev-client.ts` therefore reads through `versions()` for
`getPrompt()`. Using `resolve()` there would quietly corrupt prompts on edit.

### Trigger.dev is not an inference provider

It supplies compute and orchestration; the task still calls out to a model
provider. With `AI_GATEWAY_API_KEY` unset, `promptflow-playground` fails:

```
GatewayAuthenticationError: Unauthenticated request to AI Gateway.
To authenticate, set the AI_GATEWAY_API_KEY environment variable.
```

So `AI_GATEWAY_API_KEY` or `OPENROUTER_API_KEY` is required regardless of which
prompt backend is active.

### Registration is effectively permanent

This is the big one. The docs say: *"Remove the prompt itself: delete its
`prompts.define()` call from your code and redeploy."* In practice:

- Deleting the file and letting the worker rebuild does **not** deregister it.
  The prompt stays listed and still resolves.
- The Trigger.dev **dashboard has no delete** either (confirmed by Martin).
- There is no API endpoint for it.

Evidence — after deleting their source files, both still resolved:

```
[RESOLVES] support-triage v1: "You are a support agent for X. Triage this ticket from Y..."
[RESOLVES] subdir-probe   v1: "Greet N briefly."
```

Sync is **additive only**. Timestamps show it: after a rebuild, prompts whose
files exist get a fresh `updatedAt`, while removed ones keep their old one and
are simply left behind.

Practical consequences:

- Prompt names are permanently taken once registered in an environment.
- Orphans accumulate. PromptFlow flags them (badge on the list, banner on the
  detail page) by comparing the registry against `id:` declarations found under
  `src/trigger` — see `src/lib/triggerdev-orphans.ts`.
- Don't design features that assume deletion works.

### `resolve()` alone is invisible in the dashboard

Resolving a prompt is just templating — it is not a generation, and it produces
no dashboard activity. Calling `prompts.resolve()` from a standalone script
registers nothing you can see, which reads as "the prompt exists but my test
run vanished".

Activity only appears when a model call happens **inside a task** and is
instrumented, i.e. `generateText`/`streamText` with the telemetry options from
`resolved.toAISDKTelemetry()`. The prompt↔generation link comes from that
telemetry, not from `resolve()`.

### `toAISDKTelemetry()` returns the whole options wrapper

It returns `{ experimental_telemetry: {...} }`, not the inner settings. So it
must be **spread** into the AI SDK call:

```ts
// right
const result = await generateText({ model, prompt: resolved.text, ...resolved.toAISDKTelemetry() });

// wrong — double-wraps, and TypeScript rejects it
const result = await generateText({ model, prompt: resolved.text,
  experimental_telemetry: resolved.toAISDKTelemetry() });
```

The wrong form fails with `Type '{ experimental_telemetry: ... }' has no
properties in common with type 'TelemetrySettings'`. Worth running `tsc` after
wiring telemetry — this one is easy to get backwards and the error message
doesn't point at the cause.

### Call history has to be reconstructed from runs

Trigger.dev keeps no prompt↔generation index, so there is nothing equivalent to
Langfuse's linked generations. Runs are the only record that a prompt was used,
and the only way to get the runs for one prompt is a tag filter:
`runs.list({ tag: "prompt:<slug>" })`.

That forces a design constraint. `runs.list()` returns `metadata`, `tags`,
`costInCents` and `durationMs`, but **not `payload` or `output`** — so the
model name, prompt version and token counts are not in the list response.
Rather than a `runs.retrieve()` per row, PromptFlow mirrors them into run
metadata:

- at trigger time (`runViaTriggerDev`): `promptName`, `promptVersion`, `model`
- during execution (`promptflow-playground`): `metadata.set("usage", …)`

One `list()` call then populates the whole table. Verified:

```json
{ "id": "run_06h3fsv4128kls153urjp63ka2", "status": "COMPLETED",
  "tags": ["playground", "prompt:greeting-test"],
  "durationMs": 1661, "costInCents": 0,
  "metadata": { "promptName": "greeting-test", "promptVersion": 1,
                "model": "openai/gpt-4o-mini",
                "usage": { "prompt_tokens": 18, "completion_tokens": 10,
                           "total_tokens": 28 } } }
```

One honest limit on this view: **it only covers runs PromptFlow dispatched.** A
model call made elsewhere in your own code won't appear unless it tags its run
the same way. The tag helper is exported (`promptRunTag` in
`src/lib/triggerdev-runs.ts`) so your own tasks can opt in.

### Inference cost comes from the AI Gateway, not Trigger.dev

`run.costInCents` is Trigger.dev **compute**. It is not the model bill — the
task pays the provider separately and Trigger.dev never sees that spend, so a
run that cost real money reports `costInCents: 0`. Using it for a column
labelled "cost" shows the wrong number.

The actual inference cost is on the AI SDK result, under
`providerMetadata.gateway`, as a decimal string in USD:

```json
{ "cost": "0.0000072", "marketCost": "0.0000072", "surchargeCost": "0",
  "gatewayCost": "0.0000072", "inferenceCost": "0.0000072",
  "inputInferenceCost": "0.0000012", "outputInferenceCost": "0.000006" }
```

`promptflow-playground` parses `cost` (falling back to `inferenceCost`) into
`metadata.inferenceCostUsd`, which the call history reports. Verified: a run
with `costInCents: 0` carried `inferenceCostUsd: 0.0000145`.

`usage.cachedInputTokens` is available from the same result and feeds the
cached-tokens column.

Two display notes:

- These amounts are far below a cent, so a fixed 4-decimal format renders
  `$0.0000` — indistinguishable from free. `formatCost` scales precision to
  magnitude instead.
- Runs recorded before this was added have no `inferenceCostUsd` and show `—`.

### Latency: the run duration is not the model latency

`run.durationMs` covers the whole task — worker start, the model call, metadata
writes — so using it for a column labelled "latency" overstates the
generation. Measured on one call: a 672ms provider attempt inside a 1050ms
`generateText`, inside a longer run. A live run showed `durationMs` 1085ms
against a model latency of 728ms.

The gateway records the provider attempt's own start and end as epoch ms:

```
providerMetadata.gateway.routing.modelAttempts[0].providerAttempts[0]
  -> { startTime: 1796285627857, endTime: 1796285628517 }   // 660ms
```

`promptflow-playground` stores the difference as `metadata.modelLatencyMs`.

The call history reports both, as separate columns — **Task time** from
`run.durationMs` and **Latency** from `modelLatencyMs` — so Trigger.dev's
overhead is visible rather than conflated with the generation. Observed on one
row: 1085ms task against 728ms model.

Latency deliberately does **not** fall back to `durationMs`. With a task-time
column present, substituting it would duplicate that column and relabel task
duration as model latency. Runs predating the capture show `—` instead, which
is honest. `taskLatency` is an optional field on `PromptObservation`, omitted by
backends (Langfuse) where the generation is the whole story.

### `runs.list()` returns newest first

Verified against three tagged runs, so the call-history table needs no
re-sorting.

### Run metadata rejects `undefined`

`metadata.set()` takes `DeserializedJson`, so `undefined` values fail
typechecking (`Type 'undefined' is not assignable to type 'DeserializedJson'`).
Coerce to `null`. Note the AI SDK returns `usage` fields as possibly
`undefined`, so a usage object passed straight through will not compile.

### `npx trigger.dev@latest` can drift from the pinned SDK

When Trigger.dev publishes a new CLI (4.9.1 appeared mid-session while the
project pinned SDK 4.9.0), `@latest` refuses to start and asks you to bump the
packages. Run the matching CLI instead — `npx trigger.dev@4.9.0 dev` — rather
than bumping the dependency just to get the worker running.

### Subdirectories under `src/trigger` are scanned

`dirs: ["./src/trigger"]` in `trigger.config.ts` is recursive, so generated
prompts can live in `src/trigger/prompts/` without extra config. Verified by
registering `subdir-probe` from that path.

### Dev registration is fast

A newly written prompt file is registered in roughly 2 seconds — the create
endpoint polls and typically returns `registered: true` on the first poll.

### The SDK only reads `TRIGGER_SECRET_KEY`

`@trigger.dev/core`'s `apiClientManager` reads `getEnvVar("TRIGGER_SECRET_KEY")`
(or `TRIGGER_ACCESS_TOKEN`) by hardcoded name. PromptFlow uses
`TRIGGERDEV_SECRET_KEY`, so every entry point must pass it explicitly via
`configure({ secretKey })`. The CLI is unaffected — it uses its own stored
login profile.

### The dev worker caches env at startup

`trigger.dev dev` reads `.env` when it starts. Changing a key and not
restarting the worker produces confusing failures that look like code bugs
(this cost us two false diagnoses). **Restart the worker after editing `.env`.**

## Two credentials, two homes

Trigger.dev mode needs **two** different credentials, and conflating them is the
easiest way to get a half-working setup. Measured, not assumed — see below.

| Credential | Scope | Can do | Lives in |
| --- | --- | --- | --- |
| `TRIGGERDEV_SECRET_KEY` (`tr_dev_sk_…`) | one project, one env | trigger runs, read prompts | `apps/web/.env` |
| Personal access token (`tr_pat_…`) | whole account | `dev`, `deploy` — i.e. **registration** | CLI store, or `TRIGGER_ACCESS_TOKEN` in CI |

The secret key is runtime-only. It cannot register anything: there is no
`tasks.create()`, no prompt-create endpoint, and no registration API at all.
Code becomes real only when the CLI syncs or deploys it.

### What this means for a new user

Bringing only a secret key gives you a working prompt list, prompt detail, and
override editing. It does **not** give you a working Playground, because the
`promptflow-playground` task is not registered in *your* project yet — a
triggered run parks in `PENDING_VERSION` instead of executing. The create-prompt
form has the same shape: it writes `src/trigger/prompts/<slug>.ts` and returns
`registered: false` with a warning, leaving the file inert until something
registers it.

Registration, once:

```bash
# Local — interactive, stores the token outside the repo
npx trigger.dev@latest login
npx trigger.dev@latest dev        # registers, and re-registers on every save

# Hosted — TRIGGER_ACCESS_TOKEN as a CI secret, as a build step
npx trigger.dev@latest deploy
```

In production there is no worker of yours: tasks execute on Trigger.dev's
infrastructure. A read-only serverless function can trigger and poll
indefinitely with just the secret key — it only needs the code registered once.

### Don't move the PAT into `.env`

Tempting, since the CLI also reads `TRIGGER_ACCESS_TOKEN` from the environment.
Three reasons not to:

- **Blast radius.** The PAT is account-scoped and can deploy to any project;
  the secret key is one project, read/trigger only. Putting the broader
  credential in the more exposed place is the wrong way round.
- **Nothing there needs it.** Next.js loads `apps/web/.env` into the server
  process, which only ever triggers and reads. It would be handing a deploy
  credential to code that never deploys.
- **It is inside the repo tree.** `.env*` is gitignored, but tooling that
  snapshots a working tree can still pick it up. The CLI's own store
  (`~/Library/Preferences/trigger` on macOS) is outside the repo entirely,
  which is the point.

### How to tell which credential did what

Both halves of a prompt creation are visible:

```
app writes src/trigger/prompts/<slug>.ts, duplicate-checks, polls   <- secret key
worker rebuilds and registers it                                     <- tr_pat_
```

The worker process has no `TRIGGER_SECRET_KEY` in its environment at all. Strip
the stored PAT (run `dev` with a clean `HOME`) and it refuses to start:

```
◇  You must login to continue.
◇  Please visit the following URL to login: https://cloud.trigger.dev/account/authorization-code/...
```

## How the integration is wired

Backend selection is env-driven (`src/lib/backend.ts`): Trigger.dev wins when
`TRIGGERDEV_SECRET_KEY` is set, otherwise Langfuse. A per-backend capability
table drives which controls the UI offers.

| File | Role |
| --- | --- |
| `src/lib/backend.ts` | backend selection + capability flags |
| `src/lib/backend-status.ts` | backend-agnostic health probe for the header |
| `packages/core/src/backends/client.ts` | the backend-neutral `PromptFlowClient` interface |
| `packages/core/src/backends/index.ts` | neutral factory + per-backend capabilities |
| `packages/core/src/backends/triggerdev.ts` | `PromptFlowClient` over the Trigger.dev API |
| `src/lib/triggerdev-codegen.ts` | generates `prompts.define()` source (pure) |
| `src/lib/triggerdev-orphans.ts` | registry vs. source-tree comparison |
| `packages/core/src/backends/triggerdev-runs.ts` | run tag convention + run→call-history mapping |
| `src/app/api/prompts/triggerdev/route.ts` | POST creates, DELETE removes (codegen) |
| `src/trigger/promptflow-playground.ts` | the task the Playground dispatches to |

### Create and remove are codegen, and dev-only

`POST /api/prompts/triggerdev` writes `src/trigger/prompts/<slug>.ts`;
`DELETE` removes it. Both need a writable filesystem and a watching worker, so
they are gated on `NODE_ENV === "development"`. PromptFlow deploys to Vercel,
where the filesystem is read-only outside `/tmp` and nothing can run a deploy
from inside a request — there the endpoint returns 501 with the generated
source to commit instead.

Generated files must be committed. They are ordinary source; a prompt created
this way and not committed disappears on the next clean checkout.

### Delete only touches generated files

A hand-authored definition can share a file with tasks — nothing stops a single
module holding both a `prompts.define()` and a `task()`, and an earlier spike in
this repo did exactly that (`greeting-test` alongside a `greet` task). Deleting
by search would destroy unrelated code, so `DELETE` only removes
`src/trigger/prompts/<slug>.ts` and returns 409 `not-generated` for anything
else. Orphan detection scans for `id:` declarations rather than file paths for
the same reason: a hand-authored prompt has no generated file but is very much
alive.

### Playground execution

With `TRIGGERDEV_SECRET_KEY` set, `/api/playground` dispatches to the
`promptflow-playground` task instead of calling the model inline. It uses
`tasks.trigger()` + `runs.poll()` — **not** `tasks.triggerAndWait()`, which only
works inside another task's run function and throws from a route handler. The
SSE wire format is unchanged, so the Playground UI needs no changes.

## Unverified

- **Whether a full `trigger.dev deploy` prunes removed prompts.** The docs imply
  it; we only tested dev sync, which does not. Given the dashboard also offers
  no delete, treat this as doubtful until someone deploys to a throwaway
  environment and checks.
- **Whether prod `prompts.list()` behaves identically.** All measurements here
  are against the dev environment.

## Gotchas checklist

- Restart `trigger.dev dev` after changing `.env`.
- `zod` must be a direct dependency of `apps/web`; a transitive-only resolution
  breaks the worker build (`Could not resolve "zod"`).
- Don't read prompts with `resolve()` — use `versions()`.
- Don't assume a prompt can be deleted. It can't.
- Commit generated prompt files.
- Spread `...resolved.toAISDKTelemetry()`; don't assign it to
  `experimental_telemetry`.
- Don't expect `resolve()` on its own to show up anywhere.
- `tasks.triggerAndWait()` throws outside a task — from a route handler use
  `tasks.trigger()` then `runs.poll()`.
- `trigger.dev runs get <id>` defaults to prod; pass `-e dev` or it reports
  "Not found" for a dev run.
- Run metadata can't hold `undefined`; coerce to `null`.
- `PromptObservation.latency` is in **seconds** (Langfuse's unit); Trigger.dev
  reports `durationMs`, so divide by 1000 when mapping.
- `run.costInCents` is compute, not inference. Model cost lives on
  `providerMetadata.gateway.cost` as a USD decimal string.
- `run.durationMs` is the whole task, not the model call. True model latency is
  the gateway's `providerAttempts[0]` start/end delta.
- Pin the CLI to the installed SDK version rather than bumping deps when
  `@latest` complains.
- The secret key cannot register anything. Registration needs a PAT via
  `trigger.dev login` (local) or `TRIGGER_ACCESS_TOKEN` (CI).
- A run stuck in `PENDING_VERSION` means the task is not registered in that
  environment, not that it is slow.
- Anything the call history needs must be in run metadata — `runs.list()`
  returns no payload or output.

## Maintaining this document

This is the running record for the Trigger.dev integration. When you learn
something about the platform that isn't derivable from reading our code, add it
here with the evidence — the command or code that showed it, and the output.
Keep the "Verified" / "Unverified" split honest; several entries here exist
precisely because the official docs say otherwise, so an unmarked guess is
worse than no entry. If you confirm or refute something in Unverified, move it
and say how you tested.

## Architecture: the backends are peers

All three backends live in `packages/core/src/backends` behind one interface, so
none is privileged and the CLI and MCP server can reach any of them:

```
packages/core/src/backends/
  client.ts           the neutral PromptFlowClient interface (pure types)
  index.ts            createPromptBackend() + capabilitiesOf()
  langfuse.ts         createLangfuseClient
  posthog.ts          createPostHogClient
  triggerdev.ts       createTriggerDevClient
  triggerdev-runs.ts  run tag + call-history mapping
```

Build a client with `createPromptBackend({ kind, ... })` rather than a
per-backend factory, so callers stay backend-agnostic.

### The capability model covers three backends

`BackendCapabilities` carries nine flags, and two of them exist because a third
backend made a boolean insufficient:

- **`deletePrompt` is tri-state** — `"delete" | "archive" | false`. Langfuse
  deletes, PostHog only archives, Trigger.dev does neither, and a boolean has to
  lie about one of them: folding archive into `false` hides a removal PostHog can
  really perform, while folding it into `true` labels an archive button "delete
  permanently". The strings are truthy and `false` is falsy, so an existing
  `if (capabilities.deletePrompt)` gate still reads correctly — only copy naming
  the operation has to branch, and `deleteVerb()` supplies the word.
- **`nativeComposition`** records that PostHog resolves prompt-to-prompt
  references itself, server-side. Trigger.dev has no composition at all.
- **`environments`** describes PostHog and Trigger.dev scoping prompts per
  environment. Descriptive only — an environment is folded into the credentials.

### Capabilities are declared, not discovered

The backends genuinely differ, so the interface alone isn't enough — a caller
needs to know what will work *before* offering it. `capabilitiesOf(kind)`
reports the backend's inherent API limits, and a consumer may narrow or widen
them for its own reasons: the web app re-enables Trigger.dev create/delete
because it can generate source files, but only in development where it has a
writable filesystem. Methods a backend can't support throw a `PromptFlowError`
rather than failing silently.

### Backends are NOT exported from the core barrel

This one bites. Importing them from `@promptflow/core` pulls the Langfuse and
Trigger.dev SDKs into the root barrel, and both are Node-only — so a **client**
component importing a pure helper like `extractVariables` from core would drag
`@trigger.dev/sdk` into the browser bundle and fail the build:

```
Client Component SSR:
  @trigger.dev/core/.../sdkScope/storage-node.js
  packages/core/src/backends/triggerdev.ts
  packages/core/src/index.ts
  apps/web/src/lib/triggerdev-codegen.ts
  apps/web/src/app/prompts/new/triggerdev-form.tsx   -> 500
```

So backends live behind a subpath: `@promptflow/core/backends`. The root barrel
stays dependency-free, exporting only pure helpers, types, and the
`PromptFlowClient` interface (a type, so no runtime cost). `createClient` is
kept there as a deprecated alias for `createLangfuseClient`.

### Error wrapping is part of the contract

Every backend must map SDK errors through `wrapError` so callers can branch on
`err.kind`. This isn't cosmetic: the prompt detail page calls `notFound()` for
`"not_found"`, so an unwrapped error turns a missing prompt into a generic
"couldn't load" page with HTTP 200 instead of a 404.

## Using Trigger.dev from the CLI and MCP server

Both resolve a backend the same way the web app does: Trigger.dev when
`TRIGGERDEV_SECRET_KEY` is set, otherwise Langfuse.

```bash
# CLI
TRIGGERDEV_SECRET_KEY=tr_dev_... promptflow prompts list
promptflow auth --triggerdev-key tr_dev_...   # or persist it to ~/.promptflow/config.json

# MCP server
TRIGGERDEV_SECRET_KEY=tr_dev_... promptflow-mcp
```

`TRIGGERDEV_PROJECT_REF` is optional and display-only — it's what the CLI and
MCP report as the origin, and what the web app shows as the project name.

Where a backend can't do something, both surfaces say so up front rather than
failing mid-run:

- `promptflow prompts push` exits immediately on Trigger.dev, because creating
  a prompt over the API is impossible — it prints the `prompts.define()`
  explanation instead of a 404 from somewhere deeper.
- `promptflow prompts list --tag ...` warns that Trigger.dev prompts carry no
  tags, so the filter will match nothing. Same for the MCP server's
  `PROMPTFLOW_TAG_FILTER`, which would otherwise expose zero prompts and look
  like a broken server.

This is `capabilitiesOf()` doing its job: the gap is declared, so each surface
can explain it.
