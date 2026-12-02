# @msn/tool-gateway — Universal Tool Gateway (S10)

TypeScript / NestJS service that serves **`msn.tools.v1.ToolGateway`** over gRPC (`Catalog`, `Invoke`, `Reconcile`).
Every external tool call made by an agent goes through it: docs/03 §12, Agent Reach (AR1–AR9) and Craft Anything
(CA4 ToolSpec + Effects, CA5 progressive toolsets + response budget). Logic ported from `aeip/packages/tool-gateway` (v2, archived in `archive/aeip-v2.bundle`).

## Call flow (`src/core/gateway.ts`)

```
route capability (core first; a hidden toolset is auto-enabled for the task on first call)
→ idempotency replay (key + fencing token)  → validate input (zod / JSON Schema)
→ PolicyService.Evaluate (phase TOOL_CALL, fail-closed)  → ownership guard ("touch only what you created")
→ resource governor (Redis slots + pacing, in-memory fallback)  → claim idempotency key
→ backend chain under ONE global deadline (skip paused / unhealthy / lower-posture backends)
→ sufficiency check (login wall / captcha ≠ success) → trust tag → nonce envelope → guard ScanSecrets redaction
→ 80 KB response budget (+ overflow ref) → record created resources → audit / complete the claim
```

Invariants enforced in code and tested:

| Rule | Where |
|---|---|
| `deny` ⇒ `POLICY_DENY`; `ask` ⇒ `APPROVAL_REQUIRED` unless a valid **single-use** approved `policy_decision_id` is presented; policy unreachable ⇒ `POLICY_DENY` | gateway + `clients/policy-client.ts` |
| FINAL codes stop the chain; NO_FALLBACK codes (permission / policy / login / consent / approval / bad input) never fall back and are never retried | `core/errors.ts`, gateway |
| Fallback only on transient codes (`TIMEOUT`, `UPSTREAM_*`, `INTERNAL`) and only to backends with posture ≥ primary (and ≥ `minPosture`) | gateway |
| Retries (exp. backoff + jitter) only for retryable codes the ToolSpec opted into; a half-open probe is one attempt | gateway |
| Non-idempotent write that timed out is never retried nor re-sent; a pending claim of such a write is never re-executed (CONFLICT → Reconcile) | gateway |
| Circuit breaker: pause per code (TIMEOUT 60 s, UPSTREAM_BROKEN 120 s, RATE_LIMITED 300 s, PLATFORM_BLOCKED 600 s …), exponential growth, single half-open probe, fingerprint change clears the pause; optional per-call scope (web fetch pauses per host) | `core/circuit-breaker.ts` |
| Health = evidence (`tools.backend_health`): empty result unhealthy, freshness window, fingerprint-bound, pass→fail regression ⇒ `tools.health_alerts`; `doctor` is offline, `check` is live | `core/health.ts` |
| Untrusted content (repo, issues, web, MCP, low-trust backends) is nonce-wrapped; forged markers and the live nonce are neutralised | `core/output.ts` |

## Registered capabilities (typed code — `src/tools/catalog.ts`)

| Toolset | Capability → tool | SE | Backends (ordered, posture) |
|---|---|---|---|
| core | `repo.read` → `github.repo_read` | SE0 | `github_app`(2), `gh_cli`(2) |
| core | `code.search` → `github.code_search` | SE0 | `github_app`, `gh_cli` |
| core | `web.fetch` → `web.fetch` | SE0 | `web_fetch`(1, egress-checked) |
| core | `web.search` → `web.search` (ranked results: title, url, snippet, `published_at`, rank, provider — then `web.fetch`) | SE0 | `web_search_searxng`(1), `web_search_brave`(1) in `MSN_WEB_SEARCH_PROVIDERS` order, egress-checked; `web_search_unconfigured` placeholder when none is set |
| core | `issue.get` → `jira.issue_get` | SE0 | `jira` |
| core | `pr.get` → `github.pr_get` (pulls.get), `pr.files` → `github.pr_files` (pulls.listFiles, `page`/`per_page`; `patch` absent for binary/huge files) — used by Code & Reviews (docs/modules/reviews.md); test `test/github-pulls.test.ts` against a fake GitHub HTTP server | SE0 | `github_app`, `gh_cli` |
| scm_write | `git.branch.create` (creates owned branch, TTL 7 d), `git.commit` (requires owned branch), `pr.open` (requires owned head, creates owned PR, TTL 14 d), `pr.comment` | SE2 | `github_app`, `gh_cli` |
| tracker | `issue.search` (SE0), `issue.comment`, `issue.transition` | SE2 | `jira` |
| ci | `ci.dispatch` (SE2), `ci.run_status` (SE0) | | `github_actions` |
| browser | `browser.qa` → `browser.playwright_qa` | SE1 | `playwright_runner` (harness sandbox proxy) |
| mcp.&lt;server&gt; | `mcp.<server>.<tool>` discovered at startup; effects/SE from MCP annotations | SE0–SE3 | `mcp_<server>` |

## Connectors (`src/connectors`)

- **GitHub App** — RS256 App JWT (node:crypto), installation lookup + installation tokens (cached, refreshed 5 min before expiry), repo content, code search, branch create, commit via git data API (blobs → tree → commit → fast-forward ref), open PR, PR comment. GitHub-specific error mapping (integration permission ⇒ PERMISSION_DENIED, rate limit ⇒ RATE_LIMITED, existing ref ⇒ CONFLICT).
- **gh CLI fallback** — same operations over `gh api`, authenticated with the **same App installation token** (equal posture).
- **Jira** (REST v3) — issue get / JQL search / comment (ADF) / transition (by id, name or target status).
- **CI** — GitHub Actions workflow dispatch + run status.
- **MCP client** — allowlisted servers only (stdio or Streamable HTTP via `@modelcontextprotocol/sdk`), list tools, call tool; each tool registered as a namespaced capability so policy, validation, breaker and untrusted framing apply.
- **Web fetch** — every URL and redirect hop is checked with `GuardService.CheckEgress`; HTML → text; login-wall / captcha detection.
- **Web search** (`src/connectors/web-search.ts`, test `test/web-search.test.ts`) — pluggable `SearchProvider`s, each its own backend (breaker, health evidence, fallback on transient codes only): **SearXNG** JSON API (`/search?format=json`, keyless, self-hostable; the instance must enable the `json` format; health probe `/config`) and **Brave Search API** (`X-Subscription-Token`; health probe = one `count=1` query, so it costs quota per health interval). Provider host goes through the guard egress allow-list (add e.g. `GET searx.internal/**` / `GET api.search.brave.com/**` to `MSN_TOOL_EGRESS_RULES`). URLs normalised (tracking params `utm_*`/`gclid`/`fbclid`…, fragments, credentials stripped) and deduped; ≤ 20 results, snippet ≤ 500 chars; results untrusted (nonce envelope). 429 ⇒ `RATE_LIMITED`, 401/403 ⇒ `PERMISSION_DENIED` (final, no fallback). No cookies, no logged-in scraping (AR10). Search listings skip the login-wall check (a snippet quoting "sign in" is not a wall; `web.fetch` checks the page). No provider configured ⇒ capability stays listed, calls fail `UPSTREAM_BROKEN` with a configuration message, health evidence unhealthy.
- **Playwright runner proxy** — `browser.qa` forwarded to `POST {MSN_HARNESS_SANDBOX_URL}/v1/browser-qa` (interface only; 412 ⇒ `SANDBOX_NOT_ATTESTED`),
  or with `MSN_PLAYWRIGHT_RUNNER=grpc` to `HarnessService.RunBrowserQa` (`GrpcPlaywrightRunner`; FAILED_PRECONDITION ⇒
  `SANDBOX_NOT_ATTESTED`, INVALID_ARGUMENT ⇒ `BAD_INPUT`, RESOURCE_EXHAUSTED ⇒ `BUSY`/`RATE_LIMITED`, DEADLINE_EXCEEDED ⇒ `TIMEOUT`).
- Resource GC reapers: delete owned branches / close owned PRs when their TTL expires.

## Run

```bash
pnpm --filter @msn/tool-gateway typecheck
pnpm --filter @msn/tool-gateway test          # all tests (integration tests skip if Postgres/Redis are down)
pnpm --filter @msn/tool-gateway test:unit     # without *.int.test.ts
pnpm --filter @msn/tool-gateway build && node services/control-plane/tool-gateway/dist/main.js
```

Requires migration `db/postgres/migrations/0016_tools.sql` (idempotency/fencing columns on `tools.invocations`,
`tools.output_overflow`, `tools.policy_token_uses`, `tools.health_alerts`): `python tools/migrate.py`.

## Ports

| Port | What |
|---|---|
| 50081 (`MSN_TOOL_GATEWAY_PORT`) | gRPC `msn.tools.v1.ToolGateway` + `grpc.health.v1.Health` |
| 8081 (`MSN_TOOL_GATEWAY_HTTP_PORT`) | HTTP `/healthz`, `/readyz`, `/metrics` (Prometheus text), `/doctor` (offline config check) |

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `MSN_TOOL_STORE` | `postgres` | `postgres` or `memory` (tests / dev without DB) |
| `MSN_DATABASE_URL` | local compose | Postgres (RLS: `app.tenant_id` + `SET LOCAL ROLE aeip_app`) |
| `MSN_REDIS_URL`, `MSN_REDIS_ENABLED` | `redis://:…@localhost:56379/0`, `true` | Governor backend (in-memory fallback if unreachable) |
| `MSN_POLICY_ADDR` / `MSN_POLICY_TIMEOUT_MS` | `localhost:50071` / 3000 | platform PolicyService |
| `MSN_GUARD_ADDR` / `MSN_GUARD_TIMEOUT_MS` | `localhost:50091` / 2000 | Rust GuardService |
| `MSN_TOOL_EGRESS_RULES` | empty (= deny all web egress) | `;`-separated guard egress DSL rules, e.g. `GET docs.python.org/**` |
| `MSN_GITHUB_APP_ID`, `MSN_GITHUB_APP_PRIVATE_KEY` (or `_FILE`), `MSN_GITHUB_API_URL`, `MSN_GITHUB_INSTALLATION_ID` | — | GitHub App (backends registered only when set) |
| `MSN_GH_CLI_ENABLED`, `MSN_GH_CLI_PATH` | `true`, `gh` | gh CLI fallback backend |
| `MSN_JIRA_BASE_URL`, `MSN_JIRA_EMAIL`, `MSN_JIRA_API_TOKEN` / `MSN_JIRA_BEARER_TOKEN` | — | Jira backend |
| `MSN_HARNESS_SANDBOX_URL` | — | Playwright runner proxy target |
| `MSN_PLAYWRIGHT_RUNNER` | `http` | `browser.qa` transport: `http` (`MSN_HARNESS_SANDBOX_URL`) or `grpc` (`HarnessService.RunBrowserQa`) |
| `MSN_HARNESS_GRPC_ADDR` | — | harness-runner gRPC address (required with `MSN_PLAYWRIGHT_RUNNER=grpc`) |
| `MSN_HARNESS_BROWSER_QA_TOKEN` | — | bearer sent to `RunBrowserQa` (the harness's `MSN_HARNESS_BROWSER_QA_TOKEN`) |
| `MSN_WEB_SEARCH_PROVIDERS` | `searxng,brave` | `web.search` provider fallback order (only configured providers are registered) |
| `MSN_WEB_SEARCH_SEARXNG_URL` | — | SearXNG base URL (keyless) |
| `MSN_WEB_SEARCH_BRAVE_API_KEY`, `MSN_WEB_SEARCH_BRAVE_URL` | —, `https://api.search.brave.com` | Brave Search API key (header only, never echoed / fingerprinted) and base URL |
| `MSN_WEB_SEARCH_DEFAULT_LIMIT` | 10 | results when the call gives no `limit` (max 20) |
| `MSN_TOOL_MCP_SERVERS` | `[]` | JSON allowlist `[{name, transport:{kind:'stdio',command,args}|{kind:'http',url}, trust?, posture?, toolAllowlist?, timeoutMs?}]` |
| `MSN_TOOL_HEALTH_INTERVAL_S` / `MSN_TOOL_HEALTH_FRESHNESS_S` | 600 / 3600 | live health checks / evidence freshness |
| `MSN_TOOL_GC_INTERVAL_S` | 900 | ownership GC |
| `MSN_TOOL_MAX_RESPONSE_BYTES` | 81920 | response budget |
| `MSN_TOOL_GOV_GLOBAL_CONCURRENCY` / `_RESOURCE_CONCURRENCY` / `_MAX_WAIT_MS` | 16 / 4 / 10000 | governor |
| `MSN_POLICY_TOKEN_MAX_AGE_S` | 1800 | max age of a presented approved decision |
| `MSN_TOOL_INJECTION_SCREEN` / `MSN_TOOL_INJECTION_THRESHOLD` | true / 3 | prompt-injection screen of every result (src/core/injection.ts): flagged ⇒ `untrusted: true` + findings, nonce envelope with an explicit warning, PDP `TOOL_RESULT` (ask ⇒ withheld for human review, deny ⇒ withheld; output kept at an evidence ref), event `tool.result_flagged` via platform EventService.Append, metric `msn_tool_results_flagged_total`. The gRPC ToolEnvelope has no `untrusted`/`injection` fields (proto unchanged): over gRPC the flag shows as trust=UNTRUSTED + the warning inside `wrapped` |
| `MSN_TOOL_GATEWAY_GRPC_TOKEN` | – (required, non-dev ≥ 16 chars, unless `MSN_ENV` is local/dev/test) | inbound gRPC calls must carry `authorization: Bearer <token>`; startup fails in staging/prod without it |
| `MSN_GRPC_TOKEN` | – | bearer sent to the platform PolicyService (required, non-dev, in staging/prod) |
| `MSN_HEALTH_TENANT` | `platform` | tenant id under which platform-wide health evidence is stored |
| `OTEL_EXPORTER_OTLP_ENDPOINT` (/ `_TRACES_ENDPOINT`) | unset ⇒ tracing off (no-op) | OpenTelemetry tracing (`src/tracing.ts`, started by `src/instrument.ts`, the first import of `main.ts`): gRPC/HTTP/pg/fetch auto-instrumentation + a `tool_gateway.invoke` span per call (capability, tool, backend, SE class, outcome, injection flag, latency — never args/results), W3C propagation to the platform PDP. Also `OTEL_EXPORTER_OTLP_PROTOCOL` (`http/protobuf` \| `grpc`), `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` (`msn-tool-gateway`), `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_TRACES_SAMPLER(_ARG)` — see docs/modules/observability.md. SIGTERM/SIGINT: `app.close()` then span flush |

## Deviations / known gaps

- **Approved decision tokens:** a presented `policy_decision_id` only satisfies an `ask`; a fresh `deny` always wins. PolicyService has no validate/consume RPC, so the token is checked read-only against `policy.decisions` (allow TOOL_CALL decision for this tool/capability, or the human resolution row `ask:<id>`) and consumed in `tools.policy_token_uses`.
- **Proto gaps** (not edited): `ToolEnvelope` has no `nonce`, overflow summary, `replayed` or auto-enabled toolsets (available in-process only); `InvokeRequest` has no autonomy / risk tier / deadline field (the gRPC call deadline is used); there is no RPC to page an `evidence://tool-output/…` overflow reference.
- Chain stops on every non-transient code, including `CONFLICT` and harness codes (stricter than the reference, which fell back on them).
- Toolset enablement is per (tenant, task) in process memory; callers can always pass `enabled_toolsets`.
- Redis governor polls (not strictly FIFO) and uses multi-key Lua across hash slots (single-node Redis; not Redis-Cluster safe).
- Health regressions are logged, counted and stored; not yet published to NATS / the inbox.
- MCP servers are allowlisted, not signature-verified; tools are discovered at startup.
- The Playwright runner contract is HTTP; it should move into `harness.proto`.

## Integration notes (system integration, 2026-12)

- Approved decision tokens: the harness PEP names tool-call resources `capability:<cap>`; the verifier strips that prefix before
  matching the tool id / capability. Table/columns of `policy.decisions` and `tools.policy_token_uses` were verified against
  migrations 0007/0016.

## Tenant integration registry (`src/integrations/`, docs/modules/admin.md)

The platform admin module keeps a per-tenant registry of integrations (`admin.integrations`, secrets envelope-encrypted
in `admin.secrets`). With the Postgres store, `wireIntegrationRegistry()` wraps the `jira`, `github_app` and
`github_actions` backends in `TenantRoutedBackend`s: per call, the caller tenant's ENABLED registry entry becomes the
existing connector (decrypted with the shared KEK), the env-configured connector is the fallback, and with neither the
call fails `PERMISSION_DENIED` (no fallback). gRPC `msn.tools.v1.IntegrationAdmin` (`api/proto/msn/tools/v1/integrations.proto`,
same port) serves `TestConnection` (read-only probes: GitHub `/app`, Actions workflows, GitLab `/user`, Jira `/myself`,
Slack empty-payload check, MCP `tools/list`; secrets scrubbed from details) and `InvalidateRegistry`.
Tenant-configured hosts must be https and public outside local/dev/test (SSRF guard); registry MCP servers are HTTP only.

**Tenant MCP servers as agent tools** (`src/integrations/tenant-mcp.ts`): every ENABLED `mcp_server` integration of a
tenant (added in Administration → Integrations or imported from a plugin marketplace on the console Plugins page) is
connected, its tools discovered and exposed **to that tenant only** as `mcpt.<serverName>.<tool>` (hidden toolset
`mcpt.<serverName>`, auto-enabled on first call), via `ToolGateway.setTenantTools` / `catalogFor` (gRPC `Catalog`).
Calls take the full pipeline (input schema, policy PDP, governor, idempotency, injection screen, invocation record).
The backend id is `mcp_<integrationId>` (it refuses other tenants), so `tools.invocations.backend` attributes usage
to the integration (connector "Most used"). Specs are rebuilt when the integration's version changes; a failed
discovery hides only that server's tools and is retried after 60 s.

| Variable | Default | Meaning |
|---|---|---|
| `MSN_TOOL_INTEGRATION_REGISTRY` | `true` | enable the registry-backed provider (needs `MSN_TOOL_STORE=postgres`) |
| `MSN_TOOL_INTEGRATION_CACHE_MS` | 30000 | per-tenant registry cache |
| `MSN_ADMIN_KEK` / `MSN_ADMIN_KEK_ID` / `MSN_ADMIN_KEK_PREVIOUS` | dev key in local/dev/test | same values as the platform (required in staging/prod) |
| `MSN_ENV` | `local` | private / loopback integration hosts allowed only in local/dev/test |

## Catalog health (Context & Models registry view)

`CatalogRequest.include_health = true` fills `ToolDescriptor.backend_health[]` with the Health Monitor status per backend
(`healthy|unhealthy|stale|unknown|missing`, last check, error code, item count, kind `mcp|connector|builtin`). Off by
default so the agent hot path does not pay for the lookups. Used by the platform's `/v1/context-models/tools`.
