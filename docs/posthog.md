# PostHog backend — notes and findings

PromptFlow can use PostHog's LLM prompt management as its prompt backend,
alongside Langfuse and Trigger.dev. This document records how that works and —
more importantly — the platform behaviours we verified by experiment, **several
of which contradict PostHog's own documentation**.

Everything under "Verified" was measured against a real project (`253172` on
`https://eu.posthog.com`, Dec 2026) using a `phx_` personal API key scoped to
`llm_prompt:read` only. Anything we could not confirm is listed separately as
unverified; please don't promote it to fact without testing.

Reproduce the read paths at any time with:

```bash
POSTHOG_PERSONAL_API_KEY=phx_... POSTHOG_PROJECT_ID=253172 \
POSTHOG_HOST=https://eu.posthog.com \
bun run packages/core/scripts/smoke-posthog.ts
```

## Mental model

PostHog sits between the other two backends. Like Langfuse, prompts are
API-managed records with immutable auto-incrementing versions and movable
labels — so most of PromptFlow works unchanged. Unlike Langfuse, a prompt is a
**single text block with no tags**, and there is **no delete**, only archive.

The one thing PostHog does that neither other backend does: it resolves
prompt-to-prompt references **itself, server-side, at fetch time**. That makes
it the only backend where PromptFlow's own composition layer has a rival, which
is why `nativeComposition` exists in the capability model.

## Capability matrix

| Capability | Langfuse | PostHog | Trigger.dev |
| --- | --- | --- | --- |
| `createPrompt` | yes | yes | no — code + deploy |
| `deletePrompt` | `"delete"` | `"archive"` | `false` |
| `editPrompt` | yes | yes | no — override only |
| `observations` | yes | yes, needs `query:read` | reconstructed from runs |
| `tags` | yes | **no** | no |
| `chatPrompts` | yes | **no** — text only | no |
| `labels` | yes | yes | no — not user-assignable |
| `nativeComposition` | no | **yes** | no |
| `environments` | no | yes | yes |

## Verified findings

### The content field is `prompt`, not `content`

PostHog's docs describe creating a prompt "with name and content". The API
returns and accepts **`prompt`**. There is no `content` field anywhere in the
response.

This is the single most dangerous discrepancy in the integration, because
reading the documented name yields `undefined` rather than an error — you get a
prompt object with an empty body and no indication anything went wrong. The
smoke script asserts a non-empty body specifically to catch it.

```json
{
  "id": "01a01ff5-894c-7fa6-b3f8-99cdf4775685",
  "name": "posthog-demo-prompt-1787242211101",
  "prompt": "create a welcome message for {{name}} to onboard them...",
  "config": null,
  "version": 2,
  "latest_version": 2,
  "version_count": 2,
  "version_description": null,
  "created_at": "2026-08-20T16:16:20.300168Z",
  "updated_at": "2026-08-20T16:16:20.300508Z",
  "deleted": false,
  "is_latest": true,
  "labels": [],
  "all_labels": [],
  "resolved_references": [],
  "outline": [],
  "prompt_size_bytes": 123
}
```

### The list envelope is DRF-style `results`, not `data`

`GET /api/environments/:project_id/llm_prompts/` returns
`{count, next, previous, results: [...]}`. Langfuse uses `data`, and PostHog's
docs don't specify. Reading `data` gives an empty list with no error — the same
silent-failure shape as the `prompt`/`content` trap.

`limit`, `offset` and `ordering` query params are honoured. Note the `next` URL
comes back pointing at `/api/projects/253172/...` rather than
`/api/environments/...` — both path forms work and the API canonicalises to
`projects`.

### There is no `/versions/` subroute

`GET .../name/:name/versions/` returns **404**. Version history cannot be
enumerated. The list and detail responses carry `latest_version` and
`version_count`, and since PostHog starts at 1, increments on every publish and
never modifies an earlier version, the version set is `1..latest_version`.
That's what `versionRange()` derives.

### Read through `resolve/name/{name}/`, not `name/{name}/`

The flat `GET .../name/:name/` response **carries no label fields at all** —
not `labels`, not `all_labels`. Those exist only on list rows. Reading prompts
through it therefore makes every prompt look unlabelled, and
`hasProductionLabel` on the detail page is always false.

`GET .../resolve/name/:name/` returns a wrapped, richer object:

```json
{
  "prompt":  { "...": "the prompt row, WITH labels" },
  "versions": [{ "version": 2, "labels": [] }, { "version": 1, "labels": [] }],
  "labels": [],
  "referenced_by": [],
  "has_more": false
}
```

Three wins: `prompt.labels` is present, `versions` is a real array rather than
something to infer from `latest_version`, and `referenced_by` names the prompts
pointing at this one — directly useful to the reference graph, and not yet
consumed.

**But it has a dangerous difference, and it is the reason this client validates
its own pins.** The two endpoints disagree on an unmatched label:

| Request | Flat `name/` | `resolve/name/` |
| --- | --- | --- |
| `?label=production` where no version carries it | **404** with a helpful `detail` | **200**, falling back to the newest version |

Silently serving a draft to a caller that asked for `production` is the worst
failure this client could have. So `getPrompt` checks what came back: if a
label was requested and the returned version does not carry it, or a version
was requested and a different one arrived, it throws `not_found` itself.

`resolve=false` is accepted here too (HTTP 200).

**This client always sends it.** PromptFlow's editor round-trips the body, so
saving resolved text would silently inline a reference and destroy it. Note the
asymmetry that follows: the Langfuse client sends no `resolve` param, so
Langfuse's own default (expand) applies, while PostHog reads never expand. That
is harmless here because this repo has no composition layer — nothing resolves
`@@@` tags client-side either — but it means a runtime consumer reading a
PostHog prompt through PromptFlow gets raw reference tags. PromptFlow Next makes
`resolve` an explicit per-call option on all backends; see its
`docs/projects.md`.

### `latest` is a reserved label and 404s

Our Langfuse client defaults to `{ label: "latest" }`, because Langfuse
auto-applies that label and the default would otherwise be `production` (which
hides drafts from the editor). **Do not carry that default to PostHog.** It
reserves `latest` as a label name, and omitting both `version` and `label`
already returns the newest version. Passing `label=latest` produces:

```
404 {"detail": "No prompt matching 'x' with label 'latest'. Fetch it without a label to see which labels it has."}
```

### Errors carry a genuinely useful `detail`

PostHog's 4xx bodies are better than anything we'd synthesise:

```
404 {"detail":"No prompt matching 'nope' in this project. List the project's prompts to see which names exist."}
403 {"detail":"API key missing required scope 'query:read'"}
```

Core's `wrapError` replaces the message for known statuses ("Prompt not
found"), which throws this away. The PostHog client therefore builds
`PromptFlowError` directly, using the exported `mapStatusToKind()` for
classification and PostHog's `detail` for the message. A unit test pins this.

### Scopes are per-capability — unlike Langfuse's single keypair

This is the biggest onboarding difference between the two backends. A Langfuse
keypair does everything; a PostHog key does only what it is scoped for.

| Scope | Needed for | Degradation if missing |
| --- | --- | --- |
| `llm_prompt:read` | browse and read prompts | **hard requirement** |
| `llm_prompt:write` | create, publish versions, set labels | read-only mode |
| `query:read` | prompt call history | history section empty |
| `project:read` | project name in the header | falls back to "PostHog" |

Measured: the test key carried `llm_prompt:read` only. `GET /api/projects/:id/`
and `POST /api/environments/:id/query/` both returned
`403 permission_denied`. Both features are written to degrade rather than
break — `getProjectName()` swallows to `null` (matching the Langfuse client),
and `getPromptObservations()` rethrows as an `auth` error that names the
missing scope, because a bare 403 sends people hunting.

`GET /api/personal_api_keys/` cannot be used to introspect a key's own scopes:
it returns `"This action does not support personal API key access"`.

### Use an app host, not an ingestion host — and require it

Prompt reads must go to `us.posthog.com` / `eu.posthog.com`. The ingestion
hosts (`us.i.posthog.com`) accept events but do not serve this API.

`host` is a **required** field on `PostHogConfig`, and `POSTHOG_HOST` is
required alongside the key and project id. There is deliberately no default:
PostHog Cloud is region-split and self-hosting is common, so defaulting to the
US host would silently query the wrong region and report an empty project
rather than an error.

### Archive is whole-prompt and restorable

There is no delete endpoint — not in the API, and not in the dashboard.
`POST .../name/:name/archive/` and `.../unarchive/` both exist (confirmed via
`OPTIONS`, which returns 200). Archiving hides a prompt from active use and
blocks fetches by name; it remains visible under "Show archived".

Archive takes no version or label parameter, so there is no way to remove a
single version. `deletePrompt(name, { version })` therefore **throws** rather
than silently archiving the whole prompt — pretending to scope something that
isn't scoped is worse than refusing.

Per the docs (not independently verified): restoring fails if an active prompt
already holds the name, which is what makes PromptFlow's rename-by-fork flow
work — the old name frees up once archived.

### Writes use `prompt` too, and labels really are `string[]`

Both were previously listed as unverified here. They are confirmed by an
earlier spike on branch `MartinW/posthog-prompts`, whose
`packages/core/scripts/create-posthog-test-prompt.ts` was run against a real
project and creates with `prompt:` (not `content:`), and whose client types
`labels` as a flat `string[]`. That branch pre-dates the `backends/`
abstraction and keeps its client at `packages/core/src/posthog-client.ts`; the
implementation here supersedes it, but its measurements stand.

Note one deliberate divergence: that spike passed `tags: ["demo"]` into
`createPrompt` and PostHog ignored them. This client **throws** instead, because
silently dropping tags on save makes the UI lie about what was stored. The
capability model declares `tags: false`, so the web app never sends them.

### Create and new-version are different HTTP calls

`POST .../llm_prompts/` creates; `PATCH .../name/:name/` publishes a new
version. PromptFlow's `createPrompt` covers both, so the client probes by name
first (404 ⇒ POST, otherwise PATCH) and sends `base_version` on the PATCH so
PostHog can reject a concurrent edit instead of clobbering someone's publish.

### Labels are one PUT each

`PUT .../name/:name/labels/:label/` with `{"version": N}`; `DELETE` on the same
path removes it. No bulk endpoint, so applying `labels: ["production"]` after a
save is a loop. `latest` is skipped (see above). Limits per the docs: max 50
labels per prompt, 128 chars, lowercase alphanumerics plus `.`/`-`/`_`, must
start and end alphanumeric, no pure-number names.

### `config` is arbitrary versioned JSON, uninterpreted

Stores model parameters (`{"model": "gpt-4", "temperature": 0.7}`) and is
returned as-is. Text-only edits preserve the previous version's config; send
`"config": null` to clear it. This is also the only place a chat-shaped
messages array could live — but PostHog does not treat it as prompt content, so
`chatPrompts` is declared `false` and `createPrompt` refuses a chat prompt
outright rather than hiding it in `config`.

### Native references overlap PromptFlow's composition layer

PostHog splices referenced prompts into the body at fetch time:
`@@@prompt:name=guardrails|label=production@@@`, one level deep, max 20 refs
per prompt, with a `resolved_references` field reporting which versions were
used. The syntax is near-identical to PromptFlow's own
`@@@langfusePrompt:...@@@` convention (which is a PromptFlow invention stored
inside prompt text, not a Langfuse feature).

**Every read in this client passes `resolve=false`.** This is a correctness
requirement, not a preference: PromptFlow's editor round-trips the body, so
fetching resolved text and saving it would silently inline a reference and
destroy it. `resolve=false` is confirmed accepted (HTTP 200).

Which layer should own resolution is an open product question, deliberately
left unresolved — see `docs/planning/multiple-projects.md`.

## Unverified

Everything here is doc-derived or inferred. The test key is read-only, and
PostHog cannot delete — only archive — so exercising the write paths would
leave permanent litter in a real project. These are covered by unit tests
against mocked responses, which pin our *intent*, not PostHog's behaviour.

- **`version_description` as the commit-message field** on create and PATCH.
- **Whether `base_version` actually triggers concurrent-edit rejection**, and
  what status/`detail` it returns when it does.
- **Whether `all_labels` is genuinely the cross-version aggregate** and `labels`
  the current version's. The names imply it; both were empty on every prompt in
  the test project, so the distinction is untested even though the element type
  is confirmed.
- **Label validation in `getPrompt` against a genuinely labelled prompt.** The
  fallback behaviour was observed, but no prompt in the test project carries a
  label, so the accept path is covered by unit tests only.
- **The entire call-history query.** The HogQL against `$ai_generation` with
  `$ai_prompt_name` / `$ai_prompt_version` could not run without `query:read`.
  The property names come from PostHog's LLM analytics docs, the positional
  column mapping is untested, and whether `$ai_latency` is seconds (assumed,
  matching `PromptObservation`) is unconfirmed.
- **Whether HogQL placeholder `values` are supported** on this endpoint. The
  client inlines the prompt name with `''` quote-escaping instead.
- **Archive freeing the name** for a new active prompt — needed by rename.
- **Label propagation latency.** Docs say the API reflects changes in seconds
  while SDK caches default to 5 minutes; which applies to our REST reads is
  untested.
- **Pagination past one page.** `limit`/`offset` are honoured, but the test
  project has 4 prompts, so multi-page behaviour was never exercised. Note
  `listPrompts` is called with `limit: 100` throughout the app.

## Gotchas checklist

- Content field is `prompt`, **not** `content`. Silent `undefined` if wrong.
- List envelope is `results`, **not** `data`. Silent empty list if wrong.
- Read via `resolve/name/`, not `name/` — the flat response has no labels.
- `resolve/name/` **silently ignores an unmatched label** and returns the newest
  version. Validate the pin yourself; `getPrompt` does.
- `host` is required. No default, by design.
- Never send `label=latest` — reserved, 404s.
- Always send `resolve=false` on reads, or editing destroys references.
- App host, not ingestion host.
- No `/versions/` subroute; derive from `latest_version`.
- Four separate scopes; two of them optional with graceful degradation.
- Archive, not delete. Whole-prompt only.
- Text only. No tags.
- `deletePrompt` is `"archive"` here — use `deleteVerb()` for any UI copy, or
  the button will promise an irreversible delete it cannot perform.

## Maintaining this document

Same rule as `docs/trigger-dev.md`: an unmarked guess is worse than no entry.
When a finding moves from Unverified to Verified, say what you ran and against
which project. The write paths are the obvious next thing to promote — doing so
needs a PostHog project the team is willing to leave archived prompts in.

## Architecture: PostHog is a peer

It implements `PromptFlowClient` behind `@promptflow/core/backends` like the
others, and inherits the same two structural rules:

- **Capabilities are declared, not discovered** — `capabilitiesOf("posthog")`
  tells the UI what to offer, so a user never finds a gap by hitting an error.
- **Backends are not exported from the core barrel.** PostHog's client is
  `fetch`-only and would survive bundling, but it stays on the
  `@promptflow/core/backends` subpath with the others so the boundary holds for
  the Node-only SDKs beside it.

## Using PostHog from the CLI and MCP server

Both resolve backends with the same most-specific-first precedence as the web
app — Trigger.dev, then PostHog, then Langfuse. Langfuse is last because its
keys may already be set for tracing alone, whereas a PostHog or Trigger.dev key
is only ever set to serve prompts.

```bash
# CLI
POSTHOG_PERSONAL_API_KEY=phx_... POSTHOG_PROJECT_ID=253172 promptflow list

# MCP server
POSTHOG_PERSONAL_API_KEY=phx_... POSTHOG_PROJECT_ID=253172 promptflow-mcp
```

The CLI also persists these to `~/.promptflow/config.json` as `posthogApiKey`,
`posthogProjectId` and `posthogHost`; env vars take precedence.
