# Context & Models (console `/context-models`)

What each agent receives (versioned **context templates**, inspected per build through **context manifests**) and which
models serve it (**model registry & routing**, **provider credentials**, **usage ledger**, cost / latency analytics), plus
the **tool registry & MCP server health** read from the Tool Gateway.

## 1. Binding contract — provider credentials (`contextModels.providers.*`)

Consumed by the Settings UI. Implemented by the platform BFF (`services/control-plane/platform/src/context-models`),
backed by the Model Gateway admin API (`/admin/providers…`). **Secrets are write-only: never returned, never logged, never
put into events or Inbox packages.**

```ts
type ProviderKind = 'anthropic' | 'openai' | 'deepseek' | 'gemini' | 'mistral' | 'azure' | 'bedrock' | 'ollama' | 'openrouter' | 'groq' | 'xai';

interface ProviderView {
  providerId: string;               // ^[a-z0-9][a-z0-9-]*$  (e.g. "anthropic", "openai", "my-bedrock")
  kind: ProviderKind | string;
  apiBase: string | null;
  region: string | null;
  enabled: boolean;
  hasCredential: boolean;           // a stored (encrypted) credential is in effect (ollama: true once configured)
  credentialUpdatedAt: string | null;   // ISO-8601, last set / rotate / clear
  lastTest: { ok: boolean; detail: string; latencyMs: number; at: string } | null;   // persisted, returned by list
  pendingApproval: { inboxItemId: string } | null;  // prod: change waiting for an Inbox approval
}
```

| tRPC (`contextModels.providers.*`) | REST | Input | Output | RBAC |
|---|---|---|---|---|
| `list()` (query) | `GET /v1/context-models/providers` | — | `ProviderView[]` | member, lead, approver, admin |
| `setCredential` (mutation) | `PUT /v1/context-models/providers/{providerId}` | `{ providerId, kind, apiBase?, region?, enabled?, secret? }` | `ProviderView` | admin |
| `clearCredential` (mutation) | `POST /v1/context-models/providers/{providerId}:clear` | `{ providerId }` | `ProviderView` | admin |
| `test` (mutation) | `POST /v1/context-models/providers/{providerId}:test` | `{ providerId }` | `ProviderView` (with `lastTest`) | admin |

`secret`: a string API key for every kind except — `bedrock`: `{ accessKeyId, secretAccessKey }` and `region` required;
`ollama`: no secret; `azure`: `apiBase` required. Validation errors → 400 / tRPC `BAD_REQUEST`.

**Production (`MSN_ENV=prod`)**: `setCredential` / `clearCredential` store the change as *pending* (encrypted) in the
gateway, open an Inbox approval (`action = model.provider.credential`, SE3; package = provider, kind, apiBase, region,
pending version — no secret) and return the view with `pendingApproval.inboxItemId`. When a *different* approver approves,
the platform's `approval.decided` hook activates exactly that pending version; rejection / expiry discards it. Other
environments apply immediately.

**Audit events** (hash-chained, platform event log): `model.provider_credential_set`, `…_cleared`,
`…_change_requested`, `…_activated`, `…_discarded`, `model.provider_tested`; the gateway also emits
`model.provider_credential_changed` to its event sink.

**Encryption at rest** (`services/intelligence/model-gateway/src/msn_model_gateway/envelope.py`) — the same scheme as
the admin module (`platform/src/admin/crypto.ts`), so envelopes are interchangeable with the same KEK:
random 256-bit DEK, AES-256-GCM over the secret; DEK wrapped by the KEK with AES-256-GCM; AAD
`msn-admin|<tenant>|model-provider:<providerId>` on both layers (envelopes do not decrypt under another tenant/provider);
JSON `{v:1, alg:"A256GCM+A256GCMKW", kid, wrappedDek, dekIv, dekTag, iv, tag, ct}` in `llm.provider_credentials`.
KEK: `MSN_MODEL_GATEWAY_KEK` (base64, 32 bytes; falls back to `MSN_ADMIN_KEK`), `…_KEK_ID`, rotation via
`…_KEK_PREVIOUS=kid:base64,…`; local/dev/test use the shared dev KEK, other envs refuse to start without one.
Runtime: the gateway builds a per-tenant provider runtime in which a stored, enabled credential wins over the provider's
env key; without a stored credential the env key applies (fallback). Cached 30 s (`MSN_MODEL_GATEWAY_OVERRIDE_TTL_S`).

## 2. Design

| Layer | Where | What |
|---|---|---|
| Context engine (Python) | `services/intelligence/ai/src/msn_ai/context/{templates,manifest,engine,grpc_service}.py` | templates, template-driven packing, manifests, `ContextInspectionService` |
| Model gateway (Python) | `services/intelligence/model-gateway/src/msn_model_gateway/{overrides,persistence,ratelimit,admin,credentials,envelope}.py` | routing overrides, usage ledger, rate limits, admin API, credentials |
| Tool gateway (TS) | `Catalog(include_health)` → `ToolDescriptor.backend_health` | backend health evidence per tool (MCP servers = `mcp_*` backends) |
| Platform BFF (TS) | `services/control-plane/platform/src/context-models/*`, `src/trpc/context-models.router.ts` | REST + tRPC, RBAC, Inbox approvals, events, analytics SQL |
| Console | `apps/console/app/context-models`, `components/context-models`, `lib/context-models.ts` | 5 tabs |

### Context templates
A template (`data/schema/context-template.schema.json`, generated from `ContextTemplate`) is keyed
`<agent_role>.<task_type>` and lists **sources** — `requirement` (task contract + ACs, always required, never
compressed), `architecture` (KG facts), `code` (code intel), `conventions` (directory rules + project baseline), `memory`
(memory by `memory_types`), `failures` (failure / negative memory = past failures & attributions), `docs` (skills +
references), `tool_results` — each with `priority` (unique, 1–100), `budget_share`, `max_tokens`, `max_items`,
`min_score` (abstention), `ranking` (`score|recency|authority|position`), `compression` (`none|truncate|summarize|digest`)
and `freshness` (`max_age_days`, `exclude_statuses` for memory; `max_turn_age` for tool results; `require_version`).
`system_share` sizes policy + role; `reserve_share` the response reserve; `system_share + Σ enabled shares ≤ 1`.

Defaults: `data/context-templates/*.json` (16 files, every role, task types feature / bugfix / refactor for developer).
Tenant versions: `ctx.templates` (immutable documents, one `active` per id); resolution tenant `role.task_type` →
default `role.task_type` → tenant `role.default` → default `role.default`. The task type comes from the request, else the
`<role>.<task_type>` memory profile of the contract, else `default`. Tenant version numbers continue after the default's.

Packing (`ContextEngine.assemble(template=…)`): slot shares derived from the template; providers of disabled sources are
not called; per source: disabled → drop, freshness → `stale`, memory types → `memory_type_excluded`, score <
`min_score` → `abstention`, ranking, `max_items`, source budget (truncate / summarize / drop by `compression`); then the
slot budgets (priority order from the template). Required items are never dropped (budget errors escalate). Every drop is
a fidelity-ledger entry **and** a `DroppedCandidate`. Digest is unchanged by inspection metadata.

### Context manifests
Every `ContextService.Assemble` persists a manifest (`ctx.manifests`, append-only): task / run (`x-msn-run-id` metadata),
template id + version + source, budget, and for each included item its source, ref, id, score, tokens, transform, trust,
content hash, *why* and a **redacted 240-char preview** (secrets/PII replaced over the whole text before truncation); each
dropped item has its reason. Raw content is never stored. `ContextInspectionService.Preview` builds the context a task
would receive (optionally with a draft template) and persists it on request (`kind = preview`).

### Model registry, routing, usage
- Registry: `/admin/deployments` — providers, deployments, tiers, breaker health (`healthy|degraded|down|unconfigured`),
  prices, effective per-tenant tier plans, 24 h stats from the ledger.
- Routing overrides (`llm.routing_overrides`, versioned): reorder existing tiers, disable deployments, narrow allow-lists,
  rate limits (rpm / tpm). Validation rejects unknown names, mixed modes, duplicates, widening the base policy, lifting
  ZDR, and any tier left without a routable deployment. Platform change requests (`llm.routing_changes`): staging applies
  at once; production opens an Inbox approval (SE3) and is applied by the `approval.decided` hook (optimistic
  `expected_version`; a stale change fails instead of overwriting).
- Usage ledger (`llm.usage`, append-only; none existed in 0000–0016): one row per call — tenant, task, run, agent role,
  project, tier, model, deployment, tokens in / out / cache, cost, latency, status (`ok|error|denied|rate_limited|
  budget_exceeded|unavailable`), error class, cache hit, failover.
- Analytics (`contextModels.usage`): SQL under RLS joined with `work.tasks` (project / role fallback, verification
  status): spend per model / agent / project / deployment, p50/p90 latency, error classes, rate-limit hits, daily series,
  **cost per verified task = all task-attributed spend ÷ verified tasks** (and average cost of a verified task).

## 3. Data model (migrations `0021_context_models.sql`, `0021_context_models_credentials.sql`)
`ctx.templates`, `ctx.manifests`, `llm.usage`, `llm.routing_overrides`, `llm.routing_changes`, `llm.provider_credentials` —
all `tenant_id` + ENABLE/FORCE RLS on `app.tenant_id`; manifests / usage / override documents are append-only for
`aeip_app` (no UPDATE/DELETE grant; templates and overrides allow status-column updates only).

## 4. APIs

### REST `/v1/context-models` (platform) and tRPC `contextModels.*`
| REST | tRPC | RBAC |
|---|---|---|
| `GET templates?role=` | `templates.list` | any member of the tenant |
| `GET templates/{id}?version=` | `templates.get` | any |
| `POST templates/{id}/versions` `{doc, baseVersion?, changeNote, activate}` | `templates.createVersion` | lead, admin |
| `POST templates/{id}/activate` `{version}` (default version = revert to default) | `templates.activate` | lead, admin |
| `GET templates/{id}/diff?from&to` | `templates.diff` | any |
| `GET manifests?taskId&runId&kind&limit`, `GET manifests/{id}`, `GET tasks` | `manifests.list/get/tasks` | any |
| `POST preview` `{taskId, taskType?, draft?, tokenBudget?, persist}` | `manifests.preview` | member+ |
| `GET models` | `models.registry` | any |
| `GET routing-changes` | `models.changes` | any |
| `POST routing/validate` `{override}` | `models.validate` | admin |
| `POST routing-changes` `{environment, override, summary}` | `models.requestChange` | admin |
| `POST routing-changes/{id}:apply` / `:cancel` | `models.applyChange` / `models.cancelChange` | admin |
| `GET tools` | `tools` | any |
| `GET usage?days&projectId` | `usage` | any |
| providers — see §1 | `providers.*` | see §1 |

### gRPC (`api/proto/msn/ai/v1/context_inspection.proto`)
`ContextInspectionService.Preview(PreviewContextRequest) → ContextPreview{manifest, package}`,
`ValidateTemplate(template) → {ok, errors, template}`. `tools.proto`: `CatalogRequest.include_health`,
`ToolDescriptor.backend_health[]` (`BackendHealth{backend, status, checked_at, error_code, detail, item_count, kind}`).

### Model Gateway admin (service token, `x-msn-tenant-id`)
`GET /admin/deployments`, `GET /admin/routing`, `POST /admin/routing/validate`, `PUT /admin/routing`,
`GET /admin/usage/summary`, `GET /admin/providers`, `PUT /admin/providers/{id}`,
`POST /admin/providers/{id}/{clear|activate|discard|approval|test}`. Attribution headers on inference calls:
`x-msn-agent-role`, `x-msn-project-id`, `x-msn-run-id`.

## 5. Events
`context.template_version_created`, `context.template_activated`, `context.preview_recorded`,
`model.routing_change_requested|applied|failed|rejected|cancelled`, provider events (§1), plus `approval.*` from the Inbox.

## 6. Configuration
Platform (module-local, `src/context-models/clients.ts`): `MSN_CONTEXT_AI_ADDR` (50051), `MSN_CONTEXT_AI_DEADLINE_MS`,
`MSN_MODEL_GATEWAY_URL` (http://localhost:4000), `MSN_MODEL_GATEWAY_TOKEN` (required outside local/dev/test; local
default `dev-token`), `MSN_MODEL_GATEWAY_TIMEOUT_MS`, `MSN_TOOL_GATEWAY_ADDR` (50081), `MSN_DATA_DIR`.
Model Gateway: `MSN_MODEL_GATEWAY_PERSISTENCE=postgres|memory`, `MSN_DATABASE_URL`, `MSN_MODEL_GATEWAY_OVERRIDE_TTL_S`,
`MSN_MODEL_GATEWAY_KEK[_ID|_PREVIOUS]`.

## 7. How to use
1. *Context templates* tab: pick a template, move the per-source sliders / priorities / ranking / compression, check the
   live budget total and errors, **Preview context** against a task with the draft, then **Save as new version**
   (optionally activate). Diff any two versions; **Revert to default** activates the repository default.
2. *Context inspection*: pick a task, open a build or preview manifest: budget per source, every injected item with score,
   tokens, reason and redacted preview, and every dropped item with its reason.
3. *Models*: effective tier plans and deployment health; admins validate and request a routing change (production goes to
   the Inbox).
4. *Usage & cost*: spend per model / agent / project, cost per verified task, latency p50/p90, error classes, rate limits.
5. *Tools & MCP*: tool registry with backend health; MCP servers with their worst backend status.

## 8. Known gaps / deviations
- The Model Gateway has no `cryptography` package in the lockfile: AES-256-GCM falls back to a pure-Python
  implementation (verified against NIST SP 800-38D and node:crypto envelopes) that is not constant-time. Add
  `cryptography` (and `psycopg[binary,pool]`, currently provided by the uv workspace venv) to the gateway's pyproject.
- Rate limits are per gateway process (divide by replicas); budgets stay the shared control.
- Providers created through the credentials API that are not in the gateway config have no deployments until the routing
  config declares models for them.
- Tenant template overrides and routing overrides are cached 30 s in the AI service / gateway.
