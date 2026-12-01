# @msn/console — web console (Next.js 15 + React 19 + Tailwind v4 + tRPC)

Dashboard, work items, inbox, evidence explorer, policies, audit, projects and memory admin for MSN AI SDLC.
Consumes the platform's tRPC router by **type only** (`import type { AppRouter } from '@msn/platform/trpc'`, superjson,
mounted at `<MSN_PLATFORM_URL>/trpc`). Page structure and pure helpers were ported from the v2 console
(`../aeip/apps/console`) and rebuilt on Tailwind + tRPC + React Query. No UI/chart libraries: charts and the plan DAG are inline SVG.

## AI-native workspace (UI/UX v2)

The shell is organised in three experience layers (Management · Engineering · AI Operations & Control) with a collapsible
sidebar (`lib/nav.ts`, `components/nav.tsx`). Key surfaces:

| Route | Content |
|---|---|
| `/` | Overview: hero prompt (hands off to the workspace), 8 pulse widgets, "what the AI is doing" (running / waiting for a human / failed), "needs your attention" |
| `/workspace` | AI Workspace, 3 panels: conversations + work in flight · chat with Claude (tool steps, proposals) · activity / approvals / context. **Supervised** mode: every write is a proposal the user confirms (executed via tRPC); **Autonomous**: writes execute within platform policy. Inbox approvals are never a tool. |
| `/analytics` | The former KPI dashboard |
| `/agents`, `/testing` | Agent catalog + model routing tiers; items in verification (live) |
| `/architecture`, `/deployments`, `/ai-ops`, `/admin` | Roadmap pages: planned capabilities + links to what exists. No fake data. |
| `/reviews`, `/reviews/[id]` | Code & Reviews (docs/modules/reviews.md): change sets (filters status / project / needs my review, new from task diff, GitHub PR or pasted diff); detail with unified + side-by-side diff, inline threads, AI findings (Apply with confirmation / Reject with reason), AC × proof-level traceability, security & docs checks (G4/GD), activity; approve / request changes gated by RBAC + tier rules. Logic `lib/reviews.ts`, tests `test/reviews.test.ts`. |

Chat: `POST /api/chat` (same-origin, session required) streams NDJSON `ChatEvent`s (`lib/chat.ts`). `lib/server/assistant.ts` uses the
Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`, formerly the Claude Code SDK; platform tools as an in-process MCP server, built-in Claude Code tools disabled; streaming, adaptive thinking, effort `medium`, refusal `fallbackModel`) with tools over the platform tRPC API, called with the user's own token. Credentials:
`ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`), inherited by the spawned Claude Code process; `ANTHROPIC_BASE_URL` may point at the model gateway;
`MSN_ASSISTANT_MODEL` overrides the model (default `claude-opus-5-5`). Provider (Settings → Workspace assistant, or `MSN_ASSISTANT_PROVIDER`): Claude, or **DeepSeek** through its Anthropic-compatible API — same Agent SDK harness, Claude Code pointed at `https://api.deepseek.com/anthropic` (override `DEEPSEEK_ANTHROPIC_BASE_URL`) with `DEEPSEEK_API_KEY` and every model slot pinned to `deepseek-flash` / `deepseek-v4-pro`; effort maps to DeepSeek's low/high/max; no refusal fallback (`lib/server/assistant-backend.ts`). Conversations are stored in the browser (localStorage).

## Run

```bash
pnpm --filter @msn/console dev          # http://localhost:3000
pnpm --filter @msn/console typecheck
pnpm --filter @msn/console test         # vitest, pure helpers only (no DOM)
pnpm --filter @msn/console build && pnpm --filter @msn/console start

# local end-to-end (platform from services/control-plane/platform/README.md)
MSN_AUTH_DEV_TOKENS="dev=acme:ann:admin|approver|lead|member|auditor" node services/control-plane/platform/dist/main.js
MSN_CONSOLE_AUTH_MODE=dev MSN_DEV_TOKEN=dev MSN_DEV_SUBJECT=ann MSN_DEV_ROLES=admin,approver,lead,member,auditor pnpm --filter @msn/console start
```

The build never contacts the platform: every route is dynamic (`force-dynamic`), data is fetched per request.

## Data flow

| Where | How |
|---|---|
| Server components | `lib/server/trpc.ts` → `createTRPCClient<AppRouter>` + `httpBatchLink` to `<MSN_PLATFORM_URL>/trpc`, `Authorization: Bearer <session token>`, `cache: 'no-store'`, timeout. Results wrapped with `settle()` → error panels (never a crashed page). |
| Client components | `lib/trpc/react.tsx` → `createTRPCReact<AppRouter>` + React Query, `httpBatchLink('/api/trpc')`. |
| `/api/trpc/[trpc]` | Same-origin proxy to the platform that adds the bearer token server-side (the token never reaches the browser; CSP keeps `connect-src 'self'`). Mutations require same-origin (`Sec-Fetch-Site`/`Origin`) — CSRF guard. Unreachable platform → tRPC-shaped `SERVICE_UNAVAILABLE`. |
| Memory admin | `lib/server/ai.ts` — typed client stub for `<MSN_AI_URL>/v1/memory*`; shows an explicit *not configured / not connected* state. |

### tRPC procedures used
`projects.list/get/create/addRepository` · `workItems.list/get/create/cancel/start/questions/traceability` · `questions.answer` ·
`specs.version/approve/amend` · `plans.get/approve` · `tasks.get/events(after)/steer/evidenceBundle/evaluateGates` ·
`inbox.list/decide` · `evidence.get` · `policies.get/putSettings/decisions` · `metrics.kpi` · `audit.reconstruct`.
Not used yet: `workItems.plan`, `workItems.draftSpec`, `specs.update` (spec authoring UI).

## Pages

| Route | Content |
|---|---|
| `/` | 8 KPIs (docs/09 §9); Task Completion Rate and Verified Success Rate side by side + false-completion gap (bar + daily band chart); intervention breakdown by reason (closed set, zero rows shown) and type; technical-debt trend (entropy warnings/task + blocking findings); cost per verified task; scope (tenant/project/work item) + window |
| `/work`, `/work/new`, `/work/[id]` | list (filters, cursor paging) · create · detail: lifecycle timeline (rework flagged), tier/autonomy, clarification questions, spec versions + approve + AC amendments (OM3 ledger), plan DAG (SVG, node status, links to tasks) + approve (bound to `profileHash`), tasks auto-refreshed every 5 s with a live event stream and steer form |
| `/tasks/[id]` | task, lease/fencing, budget meters, events polled via `tasks.events?after=seq`, steer, evidence bundle summary, re-evaluate gates |
| `/inbox` | questions (options + recommended), approvals (package summary, diff ref, evidence links, SE class, tier, rollback plan, package hash, **2-person indicator** with approvals so far; requester cannot self-approve), escalations (diagnosis, options); decide actions; 10 s refresh |
| `/evidence`, `/evidence/[taskId]`, `/evidence/record/[id]` | traceability per work item; per task: AC × proof-level matrix, gates G0–G6/GD vs tier requirements (`missing` shown), unknowns (blocking first), coverage ledger with explicit **unexamined** cells, limitations, approvals, runtime; single evidence record with integrity + bindings |
| `/policies` | bundle, typed policies, settings (JSON editor for admins with `expectedVersion`; read-only otherwise), recent decisions |
| `/audit` | execution chain reconstruction (hash-chain validity, agent runs, merged chronological chain; flags tool calls without a policy decision) |
| `/projects`, `/projects/[id]` | list, create, add repository |
| `/memory` | memory admin against the AI service (stub; not-connected state) |
| `/api/healthz`, `/api/readyz` | liveness; readiness = valid config + platform `/healthz` (AI reported, not required) |

Accessibility: skip link, landmarks, `aria-current`, live regions for polling/mutations, status glyphs in addition to colour,
SVG charts with `aria-label` + screen-reader data tables, keyboard-scrollable tables. Dark/light follows `prefers-color-scheme`.

## Security

- `middleware.ts`: per-request nonce CSP (`script-src 'nonce-…' 'strict-dynamic'`, `frame-ancestors 'none'`, …;
  `upgrade-insecure-requests` only on TLS/staging/prod) + static headers in `next.config.mjs` (HSTS, nosniff, DENY, COOP/CORP).
- Auth: `MSN_CONSOLE_AUTH_MODE=dev` uses `MSN_DEV_TOKEN` server-side and is **refused when `MSN_ENV=prod`** (middleware 500, env
  schema error, readyz 503). Default `oidc`: `msn_session` httpOnly cookie holding the access token; claims are decoded only to
  hide controls — the platform verifies every call.
- Untrusted content (event payloads, diagnosis, evidence summaries, diffs) is rendered as text only.

## Environment

| Var | Default | |
|---|---|---|
| `MSN_ENV` | `local` | local/dev/test/staging/prod |
| `MSN_PLATFORM_URL` | `http://localhost:8080` | platform HTTP base (tRPC at `/trpc`) |
| `MSN_AI_URL` | – | AI service HTTP base for memory admin (unset ⇒ not configured) |
| `MSN_CONSOLE_AUTH_MODE` | `oidc` | `dev` \| `oidc` |
| `MSN_DEV_TOKEN` / `MSN_DEV_SUBJECT` / `MSN_DEV_TENANT` / `MSN_DEV_ROLES` | – / `dev-user` / – / `viewer` | dev mode only; roles are UI hints and should match the platform's dev token |
| `MSN_OIDC_ISSUER` / `MSN_OIDC_TENANT_CLAIM` / `MSN_OIDC_ROLES_CLAIM` | – / `msn_tenant` / `roles` | |
| `MSN_UPSTREAM_TIMEOUT_MS` | `10000` | platform / AI call timeout |
| `MSN_CONSOLE_STANDALONE` | `1` except on win32 | `output: 'standalone'` (needs symlink rights on Windows) |

Port: 3000.

## Gaps / deviations

- Memory admin: the AI service has no HTTP memory API and there is no platform proxy contract (`/v1/memory*` is not served by
  the platform) — the page is a typed stub with a not-connected state; transition/forget forms will be added with the API.
- No repository list procedure on the platform (added repos are confirmed inline only).
- Live events use polling (`tasks.events?after=`), as the platform offers no SSE/subscription.
- KPI baseline is `null` from the platform, so "vs baseline" deltas are not shown.
- Spec authoring (`workItems.draftSpec`, `specs.update`) has no UI yet.
- `notFound()` on streamed dynamic pages renders the not-found UI with HTTP 200 (Next streaming behaviour with `loading.tsx`).
- Dark mode follows the OS setting (no manual toggle).

## Architecture (`/architecture`, docs/modules/architecture.md)

Project picker; documents & diagrams (SVG renderer of the typed model in `lib/architecture.ts` + `components/architecture/diagram-svg.tsx`
— no Mermaid runtime; layered layout with column wrapping, sequence lifelines, keyboard-focusable nodes), node side panel with
component → code links, Mermaid source, version history, visual before/after diff (added green, removed red, changed amber), JSON
edit → new immutable version, ADR list/detail with lifecycle actions, "Generate from repo" and "Draft from work item" (Architect
Agent via the platform). The work item page has an Architecture section (`components/architecture/work-item-architecture.tsx`).
Tests: `test/architecture.test.ts`.

## Administration & sign-in (`/admin`, `/login`, docs/modules/admin.md)

- `/login`: tenant id → *Sign in with SSO* when the tenant has SSO enabled (OIDC code + PKCE run by the platform;
  `app/api/auth/sso/start` → IdP → `app/api/auth/callback`, state bound to the browser by the httpOnly `msn_oidc_state`
  cookie). *Developer sign-in* with a dev token only when `MSN_ENV` is local/dev/test. `/login/invite?token=` accepts
  invitations. *Sign out* (nav) revokes the server-side session (`app/api/auth/logout`).
- `msn_session` holds an opaque platform session token; `lib/server/session.ts` resolves subject/tenant/roles via
  `GET /v1/auth/me` (once per request). JWT cookies are still decoded locally; `MSN_CONSOLE_AUTH_MODE=dev` is unchanged.
- `/admin` (admin only, 403 panel otherwise): tabs Users · Teams · Roles & permissions (server-generated matrix) · SSO
  (write-only secret, claims mapping JSON, session policy, *Test login*) · Integrations (health + *Test connection*) ·
  API tokens (shown once) · Audit. Components in `components/admin/`, pure logic in `lib/admin.ts` (tested in `test/admin.test.ts`).
- Env: `MSN_CONSOLE_URL` (public origin for the OIDC redirect URI; default request origin), `MSN_CONSOLE_TENANT` (login default).

## Deployments (`/deployments`, docs/modules/deployments.md)

Environment board (version running per environment, health and when it was checked, run in flight, last run, protection,
freeze), release list + deployment history; `/deployments/releases/new` (releasable work items, artifact digests, notes);
`/deployments/releases/[id]` (work items with lifecycle + G5/G6, production evidence, timeline, runs, live log viewer,
approvals with risk summary and Inbox link, rollbacks, RBAC-aware actions: submit along the promotion path, approve/reject,
cancel, rollback with the recorded plan in an in-page `<dialog>` — `components/deployments/confirm-dialog.tsx`);
`/deployments/runs/[id]` (run detail + log); `/deployments/environments` (create/edit protection, driver + JSON config with the
driver schema, archive). Logic in `lib/deployments.ts`; tests `test/deployments.test.ts`.

## Harness (`/harness`, docs/modules/harness.md)

Replaces the former `/ai-ops` "Harness & Models" roadmap page (which now redirects; Context & Models is its own module).
`/harness` runner health cards + live sessions table; `/harness/sessions/[id]` loop phase rail, step-by-step timeline
(tool calls with policy / guard / hook decisions, args and results as data), checkpoints with "Resume from here…",
operator controls (pause / resume / cancel / steer / resume request; lead|admin; in-page `<dialog>` confirm with reason —
`components/harness/confirm-dialog.tsx`), budget meters, sandbox + attestation + egress + credential proxy, failure
attribution, entropy, live event feed (bridged StreamEvents, cursor-polled like the task event stream);
`/harness/policies` tool policy matrix per tier + human approval points; `/harness/budgets` per-task / per-agent-run
limits (above the tier default ⇒ Inbox approval). Logic in `lib/harness.ts`; tests `test/harness.test.ts`.

## Context & Models (`/context-models`)

Tabs: context templates (editor with per-source sliders and validation, versions, diff, activate / revert, draft preview),
context inspection (manifests per task: injected items with score, tokens, reason, redacted preview; dropped items with
reasons), models (tier plans, deployment health, routing change requests), usage & cost (charts from `components/charts.tsx`),
tools & MCP servers. Logic in `lib/context-models.ts` (tested in `test/context-models.test.ts`). See
`docs/modules/context-models.md`.
