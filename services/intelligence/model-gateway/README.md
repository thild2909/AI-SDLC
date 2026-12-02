# MSN Model Gateway (`services/intelligence/model-gateway`, Python)

The single LLM egress for MSN AI SDLC. It runs a **LiteLLM Router** plus MSN plugins: tenant data policy, LLM_REQUEST
and LLM_RESPONSE redaction, per-tenant and per-task budgets, a posture-preserving failover breaker, relay session
tokens for sandboxes, and metering.

Specs: `docs/04-infrastructure.md §6`, `docs/03-target-architecture.md §8` (LLM_REQUEST / LLM_RESPONSE phases) and
`docs/architecture/09-build-plan.md §9` (KPI 6, cost per verified task). The logic is ported from `aeip/apps/model-gateway` (v2, archived in `archive/aeip-v2.bundle`)
(v2, TypeScript).

## Run

```bash
.venv/Scripts/python.exe -m uvicorn msn_model_gateway.app:app --port 4000     # from repo root
# or: .venv/Scripts/python.exe -m msn_model_gateway   (uses MSN_MODEL_GATEWAY_HOST/PORT)
.venv/Scripts/python.exe -m pytest services/intelligence/model-gateway -q                  # unit + e2e (fake providers)
.venv/Scripts/python.exe -m pytest services/intelligence/model-gateway -q -m integration   # Redis at localhost:56379
```

## Endpoints (port `MSN_MODEL_GATEWAY_PORT`, default 4000)

| Method / path | Who | Notes |
|---|---|---|
| `POST /v1/chat/completions` | service, session | OpenAI-compatible. `stream: true` returns SSE ending in `data: [DONE]`. The gateway always requests usage upstream; the usage chunk is forwarded only if the client set `stream_options.include_usage`. |
| `POST /v1/messages` | service, session | Anthropic Messages. Passthrough to Anthropic/Bedrock, translated for OpenAI (Responses API), Azure and Ollama. Streams Anthropic SSE unchanged. `anthropic-beta` is forwarded. |
| `POST /v1/embeddings` | service | OpenAI-compatible (`model: msn-embed`). |
| `GET /v1/models` | service, session | Tiers, logical models and deployments, filtered by tenant policy and token scope. |
| `POST /v1/relay/session-tokens` | service only | Body: `{tenant_id, task_id, session_id, ttl_s?, models?}` (camelCase also accepted). Returns `201 {token, expires_at, expires_in, …}`. TTL is clamped to 60–3600 s. |
| `GET /healthz`, `/readyz`, `/metrics` | open | `readyz` reports the usage store (`redis`, `memory-fallback` or `memory`). `metrics` is Prometheus text. |

Response headers: `x-msn-request-id`, `x-msn-route` (the deployment that served the call), `x-msn-failover: true`, and
`x-msn-redactions: <n>`.

Errors use the endpoint's native shape: OpenAI `{"error":{message,type,code}}` or Anthropic
`{"type":"error","error":{type,message}}`. The codes are:

| Status | Meaning |
|---|---|
| 400 | Bad input, or over the tenant's max context |
| 401 | Authentication failed |
| 403 | Denied by policy or by the session-token scope |
| 404 | Unknown model |
| 429 | `budget_exceeded` |
| 503 | `overloaded_error`: no provider available. Comes with `retry-after`. |

## How callers use it

**AI service** (`msn_ai.core.llm.GatewayLLM`) uses LiteLLM's OpenAI client:
- `model="openai/msn-<tier>"`, `api_base=<url>/v1`, `Authorization: Bearer <service token>`.
- Headers `x-msn-tenant-id` (required) and `x-msn-task-id` (optional; an empty value counts as absent).
- This flow was verified live against the gateway.

**Go harness / sandbox agent CLIs** use the model relay:
1. Harness-runner (service token) mints a token:
   `POST /v1/relay/session-tokens {"tenant_id":"t1","task_id":"T-101","session_id":"sbx-…","ttl_s":900,"models":["msn-balanced"]}`.
2. It injects the token into the sandbox as `ANTHROPIC_AUTH_TOKEN` (sent as `Authorization: Bearer`) or
   `ANTHROPIC_API_KEY` (sent as `x-api-key`), with `ANTHROPIC_BASE_URL=http://<relay>`.
3. The CLI's native model names map through `model_aliases`. For example, `claude-*sonnet*` → `msn-balanced`.

A session principal is pinned to the token's tenant and task: `x-msn-*` headers that disagree are rejected with 403.
It can only call the inference endpoints and `/v1/models`. It cannot mint tokens or call embeddings. Provider keys
never leave the gateway.

## Request pipeline

1. **Authenticate** the caller (service or session).
2. **Load tenant policy.** Unknown tenants get 403 unless `allow_unknown_tenants` is set.
3. **Check budgets** for the tenant period and for the task (`budget_exceeded` at 100% or more).
4. **LLM_REQUEST redaction:**
   - The pure-Python scanner always runs. Rules cover AWS keys, GitHub, `sk-…`, Slack, JWT, Bearer, connection
     strings, credential assignments, private keys, email, Luhn-valid cards, SSN and phone.
   - When `MSN_GUARD_ADDR` is set, the Rust guard's `GuardService/ScanSecrets` runs first. If the guard fails, the
     gateway falls back to the local scanner, so redaction still happens.
   - Only free-text fields are changed. Thinking blocks, signatures, ids, schemas and binary data are left alone.
5. **Route plan.**
   - The requested name is resolved from a tier (`msn-fast|msn-balanced|msn-frontier|msn-local|msn-embed`), a logical
     model, a `provider/model` ref, or an alias (glob).
   - The result is an ordered list of deployments, filtered by:
     - mode (chat or embedding);
     - provider credentials present;
     - provider and region allowlists;
     - **ZDR-required tenants go only to ZDR deployments**;
     - model allowlist;
     - context window and tenant max context;
     - session-token `models`.
   - **Posture rule:** after filtering, any candidate whose `posture` is below the first remaining candidate's is
     dropped. Failover never downgrades data handling.
6. **Breaker admission.** The first candidate whose provider breaker admits the call becomes the primary.
7. **LiteLLM Router call:**
   - Called as `router.acompletion` / `aanthropic_messages` / `aembedding`, with `model=<primary>` and
     `fallbacks=[rest of the plan]`.
   - Each Router model group is exactly one deployment.
   - The Router's **`fallback_access_check`** re-checks every fallback against the plan and the breaker, and refuses
     any fallback after a client error.
   - **`MsnRouterHooks` (LiteLLM `CustomLogger`)** receives every per-attempt outcome through
     `async_post_call_{failure,success}_deployment_hook`.
8. **Breaker:**
   - 401/403/404 trip immediately.
   - 408/409/429/5xx and network errors trip after `transient_threshold` failures in a row.
   - Other 4xx errors neither trip the breaker nor fail over.
   - Cooldown ladder is 60 s → 300 s → 1800 s. Half-open allows one probe.
   - For streams, success is recorded at the first chunk and a mid-stream break counts as a transient failure.
9. **LLM_RESPONSE.** Secrets and PII in model output are counted (streams: over the joined text at stream end).
   Non-streamed output is also redacted when `redact_response` is set for the tenant; such tenants get a 400 for
   `stream: true` (a streamed secret cannot be redacted reliably).
10. **Metering:**
    - Tokens are recorded as input, cache_read, cache_write and output.
    - Cost uses the config `prices` table if present, else LiteLLM's cost map (`litellm.cost_per_token`).
    - A model with neither (or only a zero LiteLLM cost) is unpriced: it is metered at 0 USD with a warning logged
      once per model + metric, and when the tenant (or task) has a USD budget it is dropped from the route (403 if
      nothing priced remains). Free local models need an explicit `Price(input_per_1m=0, ...)`.
    - Latency and TTFT are recorded.
    - Counters are stored in Redis (`msn:mgw:usage:tenant:<t>:<period>` and `…:task:<t>:<task>`), with an in-memory
      fallback.
    - Events: `llm.usage_recorded`, and `budget.threshold_reached` at 50, 80 and 100%.

## Configuration

Behaviour is typed code: `config.py` (Pydantic models) and `defaults.py` (the default Model Router policy). An
operator can replace the whole document with JSON. YAML is refused.

| Env var | Default | Meaning |
|---|---|---|
| `MSN_ENV` | `local` | `local` or `test`: dev service token `dev-token` and a dev HMAC key if none are set. Unknown tenants are allowed in `local` with the default config. |
| `MSN_MODEL_GATEWAY_HOST` / `_PORT` | `0.0.0.0` / `4000` | Bind address (used by `python -m msn_model_gateway`). |
| `MSN_MODEL_GATEWAY_SERVICE_TOKENS` | (local: `dev-token`) | Comma list of `name:token` (or bare tokens). |
| `MSN_MODEL_GATEWAY_TOKEN_KEYS` | (local: dev key) | Comma list of HMAC keys, each ≥16 bytes. The first signs; all verify (rotation). Required outside local/test. |
| `MSN_MODEL_GATEWAY_CONFIG_JSON` / `_CONFIG_FILE` | Python defaults | Full `GatewayConfig` as inline JSON or as a `.json` file. |
| `MSN_MODEL_GATEWAY_TENANTS_JSON` | – | Overlay of `{tenant_id: TenantPolicy}`. |
| `MSN_MODEL_GATEWAY_ALLOW_UNKNOWN_TENANTS` | unset | `true` applies `default_tenant` to unknown tenants. |
| `MSN_REDIS_URL` | `redis://:msn_dev_password@localhost:56379/0` | Shared budget counters. |
| `MSN_MODEL_GATEWAY_REDIS_ENABLED` | `true` | `false` uses in-memory counters only. |
| `MSN_MODEL_GATEWAY_EVENTS_URL` | – | POST each event envelope as JSON (for example, to the platform ingest). |
| `MSN_MODEL_GATEWAY_EVENTS_NATS` + `MSN_NATS_URL` | `false` | Publish to `msn.<tenant>.<domain>.<event>` (JetStream, `Nats-Msg-Id` set for dedup). |
| `MSN_GUARD_ADDR` | – | Rust guard gRPC address (for example `localhost:50091`) for `ScanSecrets`. |
| `MSN_MODEL_GATEWAY_HTTPX_TRANSPORT` | `false` | Make LiteLLM use httpx instead of aiohttp. |
| Provider keys | – | Read from `api_key_env` per provider: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `AZURE_API_KEY`. Bedrock uses the AWS credential chain; Ollama needs none. |

Providers whose key variable is unset are excluded from routing and from the Router model list. `readyz` shows the
configured set.

### Schema (`GatewayConfig`)

```text
providers[]: id, kind (anthropic|openai|bedrock|azure|ollama), api_base?, api_key_env?, api_version?,
             aws_region_name?, region?, zdr, posture (0-100; default 50 if zdr else 10), timeout_s, enabled,
             litellm_params{}
models{logical}: deployments[] (provider, model, drop_params[], litellm_params{}), mode (chat|embedding),
             context_window?
tiers{name}: [logical | provider/model, ...]        # ordered Model Router policy
model_aliases{glob}: tier | logical | ref           # e.g. "claude-*sonnet*": "msn-balanced"
prices{ref|logical}: input_per_1m, output_per_1m, cached_input_per_1m?, cache_write_per_1m?
tenants{id}: allowed_providers?, allowed_regions?, zdr_required, allowed_models? (tiers/logical/refs),
             max_context_tokens, budget{usd?,tokens?}, budget_period (day|month), task_budget{usd?,tokens?},
             redact_secrets, redact_pii, redact_response
default_tenant, allow_unknown_tenants
breaker: transient_threshold (3), cooldown_ladder_s ([60, 300, 1800])
router: num_retries (0), max_fallbacks (10), routing_strategy, litellm_cooldowns (false), timeout_s?
session_token_default_ttl_s (900, ≤3600), max_body_bytes, emit_usage_events
```

Each deployment belongs to exactly one logical model. A duplicate `provider/model` across models is a config error.

### Default policy (`defaults.py`)

| Tier | Models, in order |
|---|---|
| `msn-fast` | `claude-haiku` (anthropic → bedrock) → `gpt-4.1-mini` (azure → openai) |
| `msn-balanced` | `claude-sonnet` → `gpt-4.1` |
| `msn-frontier` | `claude-opus` → `claude-sonnet` |
| `msn-local` | Ollama `llama3.1` |
| `msn-embed` | `text-embedding-3-small` (azure → openai) → Ollama `nomic-embed-text` |

- Claude model IDs are `claude-haiku-5-5`, `claude-sonnet-5-5` and `claude-opus-5-5`; Bedrock IDs are
  `anthropic.<id>`.
- These Claude models drop `temperature`, `top_p` and `top_k`, because the 5.5 generation rejects sampling params.
- Postures: ollama-local 100, bedrock 80, anthropic 50, azure 40, openai 10. Because of the posture rule, a
  Claude-primary tier never fails over to OpenAI.

## Metrics

| Metric | Labels |
|---|---|
| `msn_llm_tokens_total` | tenant, provider, model, token_type |
| `msn_llm_cost_usd_total` | tenant, provider, model |
| `msn_llm_request_duration_seconds` (histogram) | tenant, provider, model |
| `msn_llm_time_to_first_chunk_seconds` | provider, model |
| `msn_llm_errors_total` | tenant, provider, model, kind |
| `msn_mgw_requests_total` | endpoint, tenant, provider, model, outcome |
| `msn_mgw_failovers_total` | from, to |
| `msn_mgw_redactions_total` | tenant, phase, kind |
| `msn_mgw_policy_denials_total` | tenant, reason |
| `msn_mgw_breaker_state` | provider (0 closed, 1 half-open, 2 open) |
| `msn_mgw_guard_errors_total` | – |

## Deviations and known gaps

1. **LiteLLM's own cooldowns are off by default** (`router.litellm_cooldowns=false`).
   - The MSN breaker owns failure handling: per provider, deterministic errors trip immediately, and cooldowns follow
     the 1/5/30-minute ladder with half-open probes. LiteLLM's flat `cooldown_time` cannot express that.
   - Cross-provider failover is the MSN plan, passed to the Router as per-request `fallbacks`.
   - `num_retries` (same deployment) is still LiteLLM's.
2. **LiteLLM 1.111 sends Anthropic Messages through its native (Rust) HTTP client,** which respx cannot intercept.
   - Provider behaviour in the e2e tests is simulated by an in-process fake provider on 127.0.0.1.
   - respx is used for httpx paths: the OpenAI provider and the HTTP event sink.
   - The tier test also uses LiteLLM `mock_response`.
3. **LiteLLM's post-stream logging for Messages imports `litellm.proxy`, which needs the `backoff` package.**
   - That package is not in the lockfile.
   - The result is a harmless "Exception ignored" warning, which appears in tests as `PytestUnraisableExceptionWarning`.
     MSN metering is independent of it.
   - **Fix:** add `backoff` (or `litellm[proxy]`) to this pyproject when deps may change.
4. **Not yet implemented:**
   - mTLS service identities (static bearer tokens only).
   - OTel spans: metrics and events are emitted, but traces are not.
   - LLM_RESPONSE redaction of *streamed* output: only non-streamed output is scanned or redacted.
   - OpenAI `/v1/responses` passthrough (used by Codex CLI).
   - `/v1/messages/count_tokens`.
   - Max context is estimated as chars/4, as in v2. No tokenizer is used.
5. **Budgets are checked before the call and charged after it,** so concurrent requests can overshoot a limit by the
   in-flight amount. There is no reservation.
6. **Client-supplied params are allowlisted per endpoint.** LiteLLM-internal keys (`api_base`, `mock_response`,
   `fallbacks`, …) are never accepted from callers. Anthropic server tools such as `web_search` in `tools` are passed
   through and are not yet policy-checked.
7. **No platform event-ingest contract exists in `api/proto/` yet.** Events are the JSON form of
   `msn.common.v1.EventEnvelope`, sent to the HTTP sink, NATS or logs.

## Context & Models module: registry, routing overrides, usage ledger, provider credentials

See `docs/modules/context-models.md` (includes the binding provider-credentials contract).
- **Admin API** (service token + `x-msn-tenant-id`): `/admin/deployments`, `/admin/routing` (GET/PUT),
  `/admin/routing/validate`, `/admin/usage/summary`, `/admin/providers` (GET/PUT `{id}`, POST `{id}/{clear|activate|
  discard|approval|test}`). With `MSN_ENV=staging|prod`, `activate` requires an Inbox approval id (attached via
  `approval` or passed as `approval_id`; a mismatch is refused).
- **Routing overrides** (`overrides.py`, `llm.routing_overrides`): typed `RoutingOverride` (tier order, disabled
  deployments, narrowing allow-lists, rate limits), validated (`validate_override`), versioned, cached 30 s.
- **Usage ledger** (`persistence.py`, `llm.usage`): every call incl. denials, budget/rate-limit refusals and outages;
  attribution headers `x-msn-agent-role`, `x-msn-project-id`, `x-msn-run-id`. Never fails a request.
- **Rate limits** (`ratelimit.py`): per tenant rpm / tpm, 429 `rate_limit_exceeded` + `retry-after`.
- **Provider credentials** (`credentials.py`, `envelope.py`, `llm.provider_credentials`): write-only, AES-256-GCM
  envelope (scheme shared with platform `src/admin/crypto.ts`), pending changes for prod approvals, test calls through
  LiteLLM, per-tenant runtime where a stored key wins over the env key (fallback), provider kinds
  anthropic/openai/deepseek/gemini/mistral/azure/bedrock/ollama/openrouter/groq/xai.
- Env: `MSN_MODEL_GATEWAY_PERSISTENCE=postgres|memory` (tests: memory), `MSN_DATABASE_URL`,
  `MSN_MODEL_GATEWAY_OVERRIDE_TTL_S` (30), `MSN_MODEL_GATEWAY_KEK` / `_KEK_ID` / `_KEK_PREVIOUS` (fallback `MSN_ADMIN_KEK*`;
  required outside local/dev/test).
- Deviation: `cryptography` and `psycopg[binary,pool]` are not in this pyproject (lockfile frozen): psycopg comes from the
  workspace venv; AES-GCM falls back to a verified pure-Python implementation (not constant-time). Add both deps.

## Tracing (OpenTelemetry, opt-in)

`msn_model_gateway.tracing`. Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set;
`create_app()` then installs an SDK TracerProvider + batch OTLP exporter (`OTEL_EXPORTER_OTLP_PROTOCOL` =
`http/protobuf` (default) | `grpc`; `OTEL_SERVICE_NAME` (default `model-gateway`), `OTEL_RESOURCE_ATTRIBUTES`,
`OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_TRACES_SAMPLER` are the standard SDK env) with W3C tracecontext + baggage, and
instruments FastAPI (server spans continue the AI service's `llm.complete` trace through `traceparent`; query strings
redacted; `/healthz` `/readyz` `/metrics` excluded), httpx (LiteLLM → providers) and the gRPC aio client (guard
ScanSecrets). The app lifespan flushes on shutdown. Unset ⇒ nothing installed, `request_span` yields `None`.

Each inference request (`/v1/chat/completions`, `/v1/messages`, `/v1/embeddings`) gets a `mgw.<endpoint>` span:
`msn.tenant_id`, `msn.task_id`, `msn.request_id`, `gen_ai.request.model`, `msn.model_tier`, `msn.provider`,
`msn.deployment`, `gen_ai.response.model`, `msn.attempts`, `msn.failover`, `msn.redactions` (count), `msn.candidates`,
`msn.agent_role`, `gen_ai.usage.input_tokens` / `output_tokens`, `msn.cache_read_tokens`, `msn.cost_usd`,
`msn.latency_ms`, `msn.outcome`, and on errors `error.type`, `http.response.status_code`, `msn.error_code`. Streamed
responses are metered at end of stream, so their usage attributes land on the HTTP server span.

Privacy rule (tested in `tests/test_mgw_tracing.py`): no message, completion or embedding input text in attributes;
error messages are not recorded. See `docs/modules/observability.md`.

## Prompt / completion log (opt-in, `promptlog.py`, migration 0060)

Off by default. Prompts and completions are **not** stored unless a tenant opts in:
`PUT /admin/prompt-log/settings {enabled, sample_rate?, max_chars?, retention_days?, actor}` (stored in
`llm.prompt_log_settings`; wins over `TenantPolicy.prompt_log` in the gateway config, which is the default).

- **Never for ZDR tenants:** enabling returns 409 `zdr_required`, and a config default is reported `active: false,
  blocked_reason: "zdr_required"`. The check uses the effective policy (a routing override can only add ZDR).
- **What is stored** (chat + messages only, never embeddings): request `messages` (+ Anthropic `system`) after LLM_REQUEST
  redaction **and** a second unconditional secret + PII pass (so `redact_pii=false` tenants still get PII-free logs),
  and the completion (non-streamed text or the joined stream), also secret + PII redacted. Thinking / image / document /
  audio / file blocks are replaced by `{"type": …, "omitted": true}`; signatures and `cache_control` are dropped.
- **Size:** each of prompt and completion is truncated to `min(max_chars, max_context_tokens × 4)` characters, newest
  messages first (roles / ids / types are never cut); `truncated`, `prompt_chars`, `completion_chars` record it.
- **Sampling:** `sample_rate` (0–1), deterministic per request id.
- **Encryption at rest:** the payload is a sealed envelope (same AES-256-GCM DEK + KEK scheme as provider credentials,
  `MSN_MODEL_GATEWAY_KEK`; AAD `msn-admin|<tenant>|prompt-log:<log_id>`). Without a KEK outside local/dev/test the prompt
  log is unavailable (503) — never plaintext.
- **Links:** `request_id` = `llm.usage.request_id` of the same call; `trace_id` / `span_id` from the active span (or the
  inbound `traceparent`); `task_id`, `run_id`, `project_id`, `agent_role` from the attribution headers.
- **Retention:** `expires_at = created_at + retention_days`; a background loop (`MSN_MODEL_GATEWAY_PROMPT_LOG_PURGE_INTERVAL_S`,
  default 3600, 0 = off) deletes expired rows of all tenants (RLS policies `purge_expired(_select)`, only with
  `app.prompt_log_purge=on` and no tenant context).
- **Logged calls:** every call that reached the route plan (ok, upstream error, unavailable, stream error). Calls
  refused before routing (auth, unknown tenant, rate limit, budget, over max context) are not logged. A log write error
  never fails the call (`msn_mgw_prompt_log_errors_total`; stored rows `msn_mgw_prompt_logs_total{tenant}`).

Admin API (service token + `x-msn-tenant-id`):

| Method / path | Response |
|---|---|
| `GET /admin/prompt-log/settings` | `{tenant_id, enabled, active, sample_rate, max_chars, retention_days, source: admin\|config\|default, blocked_reason, updated_by, updated_at, zdr_required, max_context_tokens, char_cap}` |
| `PUT /admin/prompt-log/settings` | same; 400 no `actor`, 422 invalid (`error.errors[]`), 409 ZDR. Emits `model.prompt_log_settings_changed`. |
| `GET /admin/prompt-logs?task_id=&run_id=&trace_id=&request_id=&project_id=&since_hours=&before=&limit=` | `{items: [{log_id, tenant_id, request_id, endpoint, requested_model, status, created_at, expires_at, trace_id, span_id, project_id, task_id, run_id, agent_role, deployment, prompt_chars, completion_chars, truncated, redactions, stream}], next_before}` — metadata only, newest first, `limit` ≤ 200; next page: `before=<next_before>` |
| `GET /admin/prompt-logs/{log_id}` | item fields + `request: {messages, system?}`, `completion: string \| null`, `usage: <llm.usage row> \| null`; 404 unknown/expired/other tenant. Emits `model.prompt_log_viewed` (viewer from `x-msn-actor`). |

## Model comparison & quality scores (`modelstats.py`, migration 0060 `llm.model_quality`)

| Method / path | Notes |
|---|---|
| `GET /admin/models/comparison?since_hours=168&group_by=deployment\|logical_model&suite=` | tenant required. `{tenant_id, since, group_by, calls_considered, task_outcomes_available, models: [{model, provider, logical_model, calls, ok, errors, success_rate, error_rate, p50_ms, p95_ms, cost_usd, cost_per_call, tokens_in, tokens_out, tasks, tasks_succeeded, tasks_failed, task_success_rate, cost_per_successful_task, error_classes, quality, price}]}`. Rows refused before routing are excluded; latency percentiles over successful calls; task outcome from `work.tasks.status` (`completed` = succeeded; `failed`/`cancelled`/`escalated` = failed); `cost_per_successful_task` = cost of this model's calls on completed tasks ÷ completed tasks. Ledger window ≤ 50 000 calls. |
| `POST /admin/models/quality` | `{suite, source?="benchmark", run_id?, measured_at?, scores: [{model, score: 0..1, samples?, pass_rate?, metrics?: {name: number}}]}` → 201 `{stored, scope: global\|tenant, suite, measured_at, unknown_models}`. No `x-msn-tenant-id` ⇒ global score. `model` = deployment ref or logical id. |
| `GET /admin/models/scores?since_hours=168&suite=` | tenant optional. `{tenant_id, generated_at, models: [{model, logical_model, provider, zdr, posture, tiers, configured, price: {input_per_1m, output_per_1m, cached_input_per_1m, cache_write_per_1m} \| null, quality: {model, suite, score, source, measured_at, run_id, samples, pass_rate, metrics, scope} \| null, observed: {calls, success_rate, p50_ms, p95_ms, cost_per_call} \| null}]}` — chat deployments only; quality = latest per (model, suite), deployment ref before logical id, tenant score before global. |
