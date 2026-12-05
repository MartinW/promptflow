# PromptFlow

A better UI for [Langfuse](https://langfuse.com) prompt management. Open core.

PromptFlow is a frontend for the prompt-management half of Langfuse, with the UX bent toward authoring and iteration: tag-first organisation and an integrated playground.

A prompt backend is the storage layer; PromptFlow is the editor. **Three are supported — Langfuse, PostHog and Trigger.dev — one per deployment, selected by env vars.** They are not equivalent, so the UI adapts to what each can actually do (see [Prompt backends](#prompt-backends)). The same prompts get consumed by separate iOS apps (different repos) to demonstrate remote prompt management for production apps.

> 🚧 In active development. Web app + CLI + MCP server + first iOS consumer (Cadence) are live.

![PromptFlow homepage](docs/homepage.png)

## Ecosystem

One Langfuse-backed prompt registry, multiple consumers:

- **Web** — `apps/web`. Authoring UI.
- **CLI** — [`@promptflow/cli`](apps/cli) — `bun run --filter cli dev prompts list` today, `npx @promptflow/cli prompts list` once published. Manage prompts from the terminal.
- **MCP server** — [`@promptflow/mcp-server`](apps/mcp-server) — register with Claude Desktop / Claude Code / Cursor; your prompts become invocable MCP Prompts.
- **Cadence** (iOS) — [github.com/MartinW/cadence](https://github.com/MartinW/cadence). Reads `voice:*` tagged prompts aloud via streamed audio (`openai/gpt-4o-audio-preview` through OpenRouter). Demonstrates the "remote prompt management" thesis — edit in the web UI, behaviour changes in the app on next launch.

## Architecture

```
   ┌──────────────────┐  ┌──────────────────┐  ┌──────────────────┐
   │  apps/web        │  │  apps/cli        │  │  apps/mcp-server │
   │  (Next.js 16)    │  │  (Commander)     │  │  (MCP stdio)     │
   │  Authoring UI    │  │  Terminal CRUD   │  │  Prompts as MCP  │
   │  + Playground    │  │  + run via OR    │  │  prompts/tools   │
   └────────┬─────────┘  └────────┬─────────┘  └────────┬─────────┘
            │                     │                     │
            └────────┬────────────┴──────┬──────────────┘
                     │  consume          │
   ┌─────────────────▼────────────────┐  │  Swift port mirrors
   │  packages/core (MIT — 45 tests) │  │  in github.com/
   │  ─ createClient()  Langfuse SDK │  │  MartinW/cadence
   │  ─ Tag namespace   voice/image…  │  │  (separate repo)
   │  ─ template + SSML validators    │  │
   │  ─ PromptFlowError typed kinds   │  │
   └─────────────────┬────────────────┘  │
                     │ HTTPS              │ HTTPS
                     ▼                    ▼
          ┌──────────────────┐  ┌──────────────────────────────┐
          │  Langfuse API    │  │  OpenRouter / Vercel AI GW   │
          │  (BYO keys)      │  │  (env-selected; Claude/GPT)  │
          └──────────────────┘  └──────────────────────────────┘
```

## Quickstart

Requires [bun](https://bun.com) ≥ 1.1 and Node ≥ 20.

```bash
git clone https://github.com/MartinW/promptflow.git
cd promptflow
bun install
cp apps/web/.env.example apps/web/.env.local
# minimum: fill in LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY
# optional: OPENROUTER_API_KEY (or AI_GATEWAY_API_KEY for Vercel AI SDK) for the Playground
bun run dev
# → http://localhost:3003
```

The dev server runs open by default — no sign-in is required. See **Authentication** below to gate access.

## Configuration

Bring your own keys. Set in `apps/web/.env.local`:

| Variable | Required | Purpose |
|---|---|---|
| `LANGFUSE_PUBLIC_KEY` | one backend required | Langfuse project public key |
| `LANGFUSE_SECRET_KEY` | one backend required | Langfuse project secret key (write access) |
| `LANGFUSE_HOST` | no | Defaults to `https://cloud.langfuse.com`. `LANGFUSE_BASE_URL` is also accepted. |
| `POSTHOG_PERSONAL_API_KEY` | one backend required | PostHog API key (`phx_…` or `phs_…`). See the scope table in [docs/posthog.md](docs/posthog.md). |
| `POSTHOG_PROJECT_ID` | with PostHog | Numeric project id from the dashboard URL |
| `POSTHOG_HOST` | with PostHog | **No default.** PostHog Cloud is region-split (`us`/`eu`), so defaulting would query the wrong region and report an empty project rather than an error. Use an app host, not an ingestion host. |
| `TRIGGERDEV_SECRET_KEY` | one backend required | Trigger.dev secret key. Runtime-only — it cannot register code. |
| `TRIGGERDEV_PROJECT_REF` | no | Display only, shown as the project name |
| `OPENROUTER_API_KEY` | optional | Required for Playground streaming |
| `AI_GATEWAY_API_KEY` | optional | Experimental: when set, the Playground streams via Vercel AI SDK + AI Gateway instead of OpenRouter (takes priority if both are set). Sends AI SDK telemetry to Langfuse via the `@langfuse/otel` span processor. |
| `AUTH_SECRET` | optional | Enables Google sign-in when all three `AUTH_*` vars are set. Generate with `bunx auth secret`. |
| `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET` | optional | Google OAuth credentials (see Authentication below). |
| `AUTH_ALLOWED_EMAILS` | optional | Comma-separated email allowlist. Only relevant when auth is enabled. Blank = no email restriction. |
| `AUTH_ALLOWED_EMAIL_DOMAINS` | optional | Comma-separated domain allowlist. Only relevant when auth is enabled. Blank = no domain restriction. If both `EMAILS` and `DOMAINS` are blank, any Google account can sign in. |

If any keys are missing, the app renders graceful "not configured" states instead of crashing.

## Prompt backends

Pick one. Selection is most-specific-first: `TRIGGERDEV_SECRET_KEY` wins, then
PostHog, then Langfuse. Langfuse is last because its keys may already be set for
tracing alone, whereas the other two are only ever set to serve prompts.

The three genuinely differ, so capabilities are **declared, not discovered** —
the UI disables a control rather than letting you find the gap by hitting an
error (`packages/core/src/backends/index.ts`).

| | Langfuse | PostHog | Trigger.dev |
|---|---|---|---|
| Create a prompt | yes | yes | **no** — code + deploy |
| Remove a prompt | delete | **archive** (restorable) | **neither** |
| Edit durably | yes | yes | **override only**, lost on deploy |
| Tags | yes | **no** | **no** |
| Chat prompts | yes | **no** — text only | **no** |
| Labels (`production`) | yes | yes | **no** — not user-assignable |
| Call history | yes | yes, needs `query:read` | rebuilt from tagged runs |
| Resolves references itself | no | **yes**, server-side | no |

### PostHog API key scopes

PostHog keys are scoped per capability, unlike a Langfuse keypair — so a key
that browses prompts fine can still be refused for call history:

| Scope | Needed for | Without it |
|---|---|---|
| `llm_prompt:read` | Browsing and reading prompts | **Nothing works** |
| `llm_prompt:write` | Creating prompts, publishing versions, setting labels | Read-only |
| `query:read` | **Prompt call history**, read from LLM analytics events | The Call history panel explains the missing scope instead of listing runs |
| `project:read` | The real project name in the header | Falls back to "PostHog" |

The last two are optional and degrade rather than breaking the app. Call history
additionally needs your app to capture `$ai_prompt_name` and
`$ai_prompt_version` on its `$ai_generation` events — the scope lets PromptFlow
read them, but something has to write them first.

Deep dives, including the platform behaviours we measured that contradict the
vendors' own docs: **[docs/posthog.md](docs/posthog.md)** and
**[docs/trigger-dev.md](docs/trigger-dev.md)**. Both keep a Verified/Unverified
split — please don't promote an entry without testing it.

## Authentication

**By default, the deployment is open** — anyone with the URL can use it. This is the simplest path for self-hosting on your own machine or a private network.

> ⚠️ **If you deploy without auth on a public URL, anyone who finds it can use your Langfuse data and burn through your OpenRouter / AI Gateway quota.** Either configure auth (below), put the app behind a VPN or Cloudflare Access, or both. There is no built-in rate-limiting.

To enable Google sign-in, set **all three** of `AUTH_SECRET`, `AUTH_GOOGLE_ID`, and `AUTH_GOOGLE_SECRET`. The middleware then redirects every unauthenticated request to `/sign-in` (Auth.js v5, JWT session strategy — no database required).

CLI and MCP server are unaffected by web auth — they call Langfuse directly with their own credentials.

**Setup**

1. **Generate `AUTH_SECRET`:** `bunx auth secret` (writes to `.env.local`, or copy into `.env`).
2. **Google OAuth:** [Google Cloud Console](https://console.cloud.google.com/apis/credentials) → *Create Credentials* → *OAuth client ID* → Web application. Add authorized redirect URIs:
   - `http://localhost:3003/api/auth/callback/google` (dev)
   - `https://<your-prod-host>/api/auth/callback/google` (prod)
   Copy the client ID and secret into `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET`.
3. **Restrict access (recommended for self-hosted):** set `AUTH_ALLOWED_EMAILS` and/or `AUTH_ALLOWED_EMAIL_DOMAINS`. With both empty, any Google account can sign in.

**Partial config = no auth.** All three of `AUTH_SECRET` / `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET` must be present, or auth is disabled entirely (fail-open). This is deliberate so a typo doesn't brick your deployment.

**Self-hosters** can swap or add providers (GitHub, Email magic link, credentials, etc.) by editing `apps/web/src/auth.ts`. Auth.js supports [80+ providers](https://authjs.dev/getting-started/authentication/oauth) out of the box.

## Features

**Web** (`apps/web`)
- Prompt list with tag filtering, search, version sidebar, inline diff.
- Compose editor with optional System Prompt + User Context fields; saves text-vs-chat type automatically
- Playground — streams via OpenRouter or Vercel AI SDK + AI Gateway (env-selected), live token/cost/latency, provider-grouped model picker, per-request provider badge
- Vercel AI SDK path emits real-time traces to Langfuse via `@langfuse/otel` (same native ingest path OpenRouter uses)
- Drafts by default — explicit "Promote to production" checkbox

**CLI** (`@promptflow/cli`)
- `prompts list / get / pull / push / run / diff` and `auth` for credential management
- Streams `prompts run` output through OpenRouter
- Round-trip JSON pull → edit → push to author prompts as files

**MCP server** (`@promptflow/mcp-server`)
- Langfuse prompts mapped to MCP **Prompts** so host LLMs can invoke them by name
- 6 tools: `list_prompts`, `search_prompts`, `get_prompt_metadata`, `render_prompt`, `refresh_prompts`, `run_prompt`
- In-memory cache with stale-while-revalidate

**`@promptflow/core`** (private workspace package)
- Typed Langfuse client wrapper, tag namespace utilities, template validation + variable substitution
- 45 Vitest unit tests

## Tag conventions

PromptFlow layers conventions on Langfuse's plain-string tags. Encoded as constants in `@promptflow/core`:

| Namespace | Purpose | Example |
|---|---|---|
| `voice:` | TTS-optimised templates | `voice:greeting` |
| `image:` | Image-generation templates | `image:product-shot` |
| `eval:` | LLM-as-judge templates | `eval:helpfulness` |
| `app:` | Scope to a consumer app | `app:cadence:greeting` |
| `lang:` | Locale | `lang:en-GB` |

Tags compose: a single prompt may carry several namespaced tags, and consumers filter by AND.

## License

- Root: MIT (`LICENSE`).
- `ee/` directory and `@promptflow/ee-*` packages: Business Source License 1.1, converting to Apache 2.0 after 4 years. Source-available — read freely, can't be used commercially without a licence.

This mirrors the [Langfuse open-core model](https://langfuse.com/license).

## Contributing

Issues with bug reports, suggestions, or just kind words are appreciated.

---

Built by [Martin Wright](https://github.com/MartinW).
