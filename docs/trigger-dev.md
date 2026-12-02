# Trigger.dev backend — notes and findings

PromptFlow can use Trigger.dev as its prompt backend instead of Langfuse, and
can route Playground generation through a Trigger.dev task. This document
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
| Linked generations per prompt | no | runs are tracked, not prompt↔generation links |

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
provider. With `AI_GATEWAY_API_KEY` unset, `playground-generate` fails:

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

## How the integration is wired

Backend selection is env-driven (`src/lib/backend.ts`): Trigger.dev wins when
`TRIGGERDEV_SECRET_KEY` is set, otherwise Langfuse. A per-backend capability
table drives which controls the UI offers.

| File | Role |
| --- | --- |
| `src/lib/backend.ts` | backend selection + capability flags |
| `src/lib/backend-status.ts` | backend-agnostic health probe for the header |
| `src/lib/triggerdev-client.ts` | `PromptFlowClient` over the Trigger.dev API |
| `src/lib/triggerdev-codegen.ts` | generates `prompts.define()` source (pure) |
| `src/lib/triggerdev-orphans.ts` | registry vs. source-tree comparison |
| `src/app/api/prompts/triggerdev/route.ts` | POST creates, DELETE removes (codegen) |
| `src/trigger/playground-generate.ts` | the task the Playground dispatches to |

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

A hand-authored definition can share a file with tasks — `src/trigger/greet.ts`
holds both the `greeting-test` prompt and the `greet` task. Deleting by search
would destroy unrelated code, so `DELETE` only removes
`src/trigger/prompts/<slug>.ts` and returns 409 `not-generated` for anything
else. Orphan detection scans for `id:` declarations rather than file paths for
the same reason: `greeting-test` has no generated file but is very much alive.

### Playground execution

With `TRIGGERDEV_SECRET_KEY` set, `/api/playground` dispatches to the
`playground-generate` task instead of calling the model inline. It uses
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

## Maintaining this document

This is the running record for the Trigger.dev integration. When you learn
something about the platform that isn't derivable from reading our code, add it
here with the evidence — the command or code that showed it, and the output.
Keep the "Verified" / "Unverified" split honest; several entries here exist
precisely because the official docs say otherwise, so an unmarked guess is
worse than no entry. If you confirm or refute something in Unverified, move it
and say how you tested.
