# @msn/platform — control plane (TypeScript, NestJS + Fastify)

API gateway (REST `/v1` + tRPC), RBAC/tenancy, work items / specs / plans / tasks, Human Inbox, evidence store + gates,
policy engine (PDP), hash-chained event log + transactional outbox → NATS. Serves the internal gRPC surface
`msn.platform.v1` (`api/proto/msn/platform/v1/platform.proto`) and calls the Rust guard and the Go orchestrator.
Logic ported from the v2 reference `aeip/packages/{policy,evidence,events,inbox,work}` and `apps/api` (v2, archived in `archive/aeip-v2.bundle`).

## Run

```bash
# from the repo root; Postgres/NATS/SeaweedFS from deploy/local/compose.yaml
.venv/Scripts/python.exe tools/migrate.py          # applies db/postgres/migrations incl. 0010_platform.sql
pnpm --filter @msn/platform build
MSN_AUTH_DEV_TOKENS="dev=acme:ann:admin|approver" node services/control-plane/platform/dist/main.js
pnpm --filter @msn/platform typecheck
pnpm --filter @msn/platform test        # unit + integration (*.int.test.ts skip themselves when Postgres/NATS/S3 are down)
pnpm --filter @msn/platform test:unit   # no infrastructure needed
```

Ports: HTTP `8080` (REST, tRPC, `/healthz`, `/readyz`, `/metrics`), gRPC `50071`.
SIGTERM/SIGINT: `/readyz` → 503, mutating requests refused (503 `UPSTREAM_TRANSIENT`), in-flight requests drained for up
to `MSN_SHUTDOWN_DRAIN_MS`, then gRPC `tryShutdown`, outbox relay stop, pool close.

## Modules (`src/modules.ts`, `src/app.module.ts`)

Domain classes are plain, decorator-free TypeScript (unit-testable, and the tRPC type graph stays consumable by the
console); Nest modules wire them with factory providers. Interface providers use symbol tokens (`src/tokens.ts`):
`GUARD_CLIENT`, `ORCHESTRATOR_CLIENT`, `BLOB_STORE`, `OUTBOX_SINK`, `PLATFORM_CONFIG`, `CLOCK`.

| Module | Contents |
|---|---|
| config | `src/config/config.ts` zod env schema (dev tokens refused outside local/dev/test) |
| db | `Db.withTenant` = transaction + `set_config('app.tenant_id')` + `SET LOCAL ROLE aeip_app` (NOBYPASSRLS); `Db.system` only for the cross-tenant outbox relay / sweepers |
| auth | OIDC JWT via JWKS (RS256/384/512, ES256; `alg:none`/HS* refused; exp required), dev tokens, service token (`x-msn-tenant`), RBAC guard (`viewer < member < lead < admin`, `approver`, `auditor`, `platform-admin`) |
| events | hash chain per tenant (`prev_hash`/`entry_hash`, chain head detects truncation), idempotency keys, transactional outbox, relay → NATS JetStream stream `MSN_EVENTS`, subject `msn.<tenant>.<domain>.<event>`, `msgID` = event id |
| work | work items (+ rule-based risk floor, autonomy capped by tier), specs (versions, content hash, OM3 amendment ledger), descriptor validation + sealing (`profileHash`), task state machine, leases + globally monotonic fencing tokens (`work.fencing_seq`), frontier scheduler, hierarchical budgets |
| policy | PDP: phases, scope order platform→tenant→project→role→session, fail-closed phases, verdicts allow/ask/deny/transform, held state updates on ASK, decision log (+ `policy.decided` event), typed built-in policies |
| evidence | content-addressed evidence ids, lineage versions, proof levels computed by code, gates G0–G6/GD, waivers only with approvals, unknowns, coverage ledger, traceability, bundle, staleness; CAS blobs via SigV4 S3 client or filesystem; presigned uploads bound to the sha256 |
| inbox | questions (recommended option), approvals (package hash, approver ≠ requester, SE4 / `two_person_rule` ⇒ 2 distinct humans, rationale, verifiable approval record), escalations, SLA sweep (escalate per level, expire), interventions + metrics |
| kpi | 8 KPIs of docs/09 §9 (+ pass@1, evidence completeness), Task Completion Rate and Verified Success Rate side by side; audit reconstruction |
| lifecycle | glue: intake → `OrchestratorService.SubmitWorkItem`, signals (`answer`, `spec_approved`, `plan_approved`, `approval_decided`, `cancel`), gate-summary checks for task completion, guards for work-item transitions, Go-orchestrator plan translation |
| api | REST controllers (`src/api/controllers.ts`), `ApiFacade` (shared by REST + tRPC), problem+json filter |
| trpc | `src/trpc/router.ts` → `export type AppRouter` (package export `@msn/platform/trpc`), superjson transformer, mounted at `/trpc` |
| grpc | `src/grpc/server.ts`, 5 services on `MSN_PLATFORM_GRPC_PORT` |
| health / metrics | `/healthz`, `/readyz` (db, grpc, nats, draining), `/metrics` (Prometheus text) |

### Typed policies (no YAML)
`src/policy/builtins.ts`, `src/policy/platform-rules.ts`, composed in `src/policy/bundle.ts` (`msn-default@2026.12.0`):
side-effect defaults (SE class × tier-capped autonomy × effects), protected paths, git guardrails (per shell segment),
shell safety (verdict of `GuardService.AnalyzeShell`), intent anchoring, budget (from `exec.budgets` of the task),
session risk, max tool calls, redaction (`GuardService.ScanSecrets`, TRANSFORM, taints the session with `secret_seen`),
egress (`GuardService.CheckEgress`, metadata hosts always denied), and the former YAML rules (deny package publish, ask
infra apply, deny destructive DDL, egress after secret, untrusted memory writes). Tenants can only change typed
PARAMETERS (`PolicySettings`, stored in `policy.bundle_settings`, optimistic `expectedVersion`), never add behaviour.
Shell commands are parsed by the guard FIRST; guard unreachable / unparseable ⇒ deny (`engine.shell-analysis`).

## REST (`/v1`, problem+json errors, `{items, nextCursor}` collections)

| Method | Path | Roles |
|---|---|---|
| POST/GET | `/v1/projects`, `/v1/projects/{id}`, `POST /v1/projects/{id}/repositories` | create: lead/admin |
| POST/GET | `/v1/work-items`, `GET /v1/work-items/{id}` (timeline, spec, plan, tasks) | create: member+ |
| POST | `/v1/work-items/{id}:cancel`, `/v1/work-items/{id}:start` (re-submit to orchestrator) | member+ |
| GET/POST | `/v1/work-items/{id}/questions`, `/v1/questions/{id}:answer` | member+ |
| POST | `/v1/work-items/{id}/spec` (draft or new version) | member+ |
| GET/PUT/POST | `/v1/specs/{id}/versions/{v}`, `…/{v}:approve`, `POST /v1/specs/{id}/amendments` | approve/amend: approver/lead/admin |
| GET/POST | `/v1/work-items/{id}/plan`, `/v1/plans/{id}`, `/v1/plans/{id}:approve` | approver+ |
| GET/POST | `/v1/tasks/{id}`, `/v1/tasks/{id}/events?after=`, `/v1/tasks/{id}/evidence-bundle`, `/v1/tasks/{id}:steer`, `/v1/tasks/{id}:evaluate-gates` | member+ |
| GET/POST | `/v1/inbox?kind=&status=`, `/v1/inbox/{id}:decide` (approve/reject/answer/resolve) | member+ (approvals: approver/lead/admin) |
| GET | `/v1/evidence/{id}` (integrity check + bindings), `/v1/work-items/{id}/traceability` | any |
| GET/PUT | `/v1/policies/{bundle}`, `GET /v1/policies/{bundle}/decisions` | PUT: admin |
| GET | `/v1/metrics/kpi?scope=tenant|project:<id>|work_item:<id>&from=&to=` | any (+ service token) |
| GET | `/v1/audit/executions/{id}:reconstruct` | lead/admin/auditor |
| GET | `/v1/audit/exports` | admin/auditor — audit export ledger, pending entries, last verification |
| POST | `/v1/audit/exports:verify` | admin/auditor — re-download + verify every exported segment (`{deep?}`) |
| POST | `/v1/audit/exports:run` | admin — export the tenant's sealed segments now |

## tRPC (`/trpc`, superjson; `import type { AppRouter } from '@msn/platform/trpc'`)

| Procedure | Kind | Input → output |
|---|---|---|
| `projects.list` / `get` / `create` / `addRepository` | q/q/m/m | – / `{id}` / `CreateProjectInput` / `{projectId, repository}` → Project(s), Repository |
| `workItems.list` | query | `{projectId?, status?, riskTier?, cursor?, limit?}` → `{items: WorkItem[], nextCursor}` |
| `workItems.get` | query | `{id}` → WorkItemDetail (`timeline`, `spec`, `planId`, `tasks`) |
| `workItems.create` / `cancel` / `start` | mutation | `CreateWorkItemInput` / `{id, reason?}` / `{id}` → WorkItemDetail (+ `orchestration`) |
| `workItems.questions` / `traceability` / `plan` / `draftSpec` | q/q/q/m | `{id}` … / `{workItemId, spec}` → questions page / traceability / Plan / SpecVersionView |
| `questions.answer` | mutation | `{id, optionId?, answer?}` → Question |
| `specs.version` / `update` / `approve` / `amend` | q/m/m/m | `{specId, version}` (+ `body` / `amendment`) → SpecVersionView / Amendment |
| `plans.get` / `approve` | q/m | `{id}` / `{id, profileHash?}` → Plan (`descriptor`, `profileHash`, `nodeStatus`, `approval`) |
| `tasks.get` / `events` / `steer` / `evidenceBundle` / `evaluateGates` | q/q/m/q/m | `{id}` (+ `after` / `message, reason?` / `gates?, waivers?`) → Task / events / EvidenceBundle / gates + summaryHash |
| `inbox.list` / `decide` | q/m | `{kind?, status?, cursor?, limit?}` / `{id, decision: DecideInput}` → InboxItem union / `{inboxItemId, status, awaitingSecondApprover}` |
| `evidence.get` | query | `{id}` → Evidence + `integrity` + `bindings` |
| `policies.get` / `putSettings` / `decisions` | q/m/q | `{bundle}` / `{bundle, settings}` / `{sessionId?, verdict?, limit?}` |
| `metrics.kpi` | query | `{scope, from?, to?}` → KpiReport |
| `audit.reconstruct` | query | `{executionId}` → events + chain check, agent runs, policy decisions, tool calls, checkpoints |

## gRPC (`msn.platform.v1`, port 50071)

Errors: RPCs returning `msn.common.v1.Error` answer domain failures **in-band** (`code != ERROR_CODE_UNSPECIFIED`);
all others fail with a gRPC status AND `grpc-status-details-bin` = `google.rpc.Status{details:[Any(msn.common.v1.Error)]}`
(`retryable` false for PERMISSION_DENIED, POLICY_DENY, BAD_INPUT, STALE_FENCING_TOKEN, …). Bearer token
(`MSN_GRPC_TOKEN`) on inbound metadata `authorization` — optional in local/dev/test, required (non-dev, ≥ 16 chars) in staging/prod.

- **PolicyService.Evaluate** → `PolicyDecision` (`verdict`, `decided_by`, `deciding_policies`, `risk_score`, `transformed_content` (JSON when not a string), `bundle_version`). Shell command = `args.command` (or `resource` for `shell.*` capabilities); write/read paths from `args.write_paths/read_paths`; EGRESS destination from `resource`/`args.url` + HTTP method in `action`; an unspecified side-effect class on a tool call counts as SE4. **ResolveAsk** commits/discards the held state updates (NOT_FOUND if unknown/already resolved).
- **EvidenceService.Record** accepts `EvidenceInput` (camelCase or snake_case keys; optional `bindings:[{target_kind,target_id,role}]`) or `{kind:"spec_replay", work_item_id, spec_id, spec_version, ambiguity_score, replay_score, blocking_open_questions, acceptance[]}` (bound to the work item; passed ⇔ replay ≥ 0.8 ∧ no blocking question). `{kind:"discovery_brief", work_item_id, tier, round, ready, phase, gaps[], required_topics[], brief_topics[]}` from the orchestrator (wil-g0-evaluation) → G0 input evidence bound to the work item (verification; params = `{tier}` so each round supersedes the previous brief; passed ⇔ ready ∧ no gap, else `blocked`; gaps → `DISCOVERY_GAP` limitations). **G0** (discovery sign-off, T3/T4) requires a current passed `discovery_brief` + an approved `discovery_signoff` approval; a brief assessed for a lower tier than the one evaluated blocks it; WI `discovery → clarifying` with reason `g0_passed` is guarded on the stored G0 result. The tenant always comes from `scope`. **Bind**, **EvaluateGates** (task gates with `task_id`; work-item gates G1/G0/G5/G6 without; `reasons` include `waiver_approval:<id>` for waived gates; `all_passed` refers to the requested gates; `summary_hash` = hash of the latest result per gate — the completion token), **Bundle**, **PresignUpload** (S3 presigned PUT, header `x-amz-content-sha256` must equal the sha256).
- **WorkService.TransitionTask** — `completed` only for `actor_kind=orchestrator` + `gate_summary_hash` equal to the hash the platform recomputes from stored gate results AND passing; `needs_fix` stores the failing summary; leaving to completed/needs_fix/escalated/cancelled/failed/recovering releases the lease; harness writes need the current fencing token; the orchestrator's verdicts imply `running → verifying`. **ClaimTask**: same holder ⇒ same token, extended TTL; other holder on a live lease ⇒ `granted=false`; none/expired ⇒ new globally increasing token; a `pending` task is promoted only if every predecessor completed; `needs_fix` re-lease = repair attempt with a new token. **ValidateFencing** authoritative. **UpsertPlan** accepts the Go plan (`{tasks:[{id, role, title, depends_on, side_effect_class, acceptance_refs, ownership_paths, output_contract, budget}], spec_id, spec_version, temporal_workflow_id}`) or a native descriptor; returns `{plan_id, task_ids{planned id → task id}, profile_hash, changed, status}`; idempotent; with a spec held by the AI service it requires a passing work-item G1. **TransitionWorkItem**: G1 for `specified`, plan approval for `planned` (T0–T1 auto, else an approved `plan:` inbox approval or `/v1/plans/{id}:approve`), release approval for `releasing` (`release:` approval, auto when tier < T2 and no SE3/SE4 task), G6 + evidence for `done`.
- **InboxService.Ask** (`task_id="wi:<id>"` = work-item question; options → option ids), **RequestApproval** (any package Struct; `two_person_rule:true` forces 2 approvers; `policy_decision_id` resolves the PDP ask on decision), **Escalate** (`task_id` may be a task id, `wi:<id>` or a work item id), **RecordIntervention** (Struct with snake/camel keys).
- **EventService.Append** — idempotent on `idempotency_key` (returns the original envelope), event type must be `<domain>.<event>`.

## Environment

| Var | Default | |
|---|---|---|
| `MSN_ENV` | `local` | local/dev/test/staging/prod |
| `MSN_PLATFORM_HTTP_PORT` / `_HOST` | `8080` / `0.0.0.0` | |
| `MSN_PLATFORM_GRPC_PORT` / `_HOST` | `50071` / `0.0.0.0` | `0` = ephemeral (tests) |
| `MSN_SHUTDOWN_DRAIN_MS` | `5000` | |
| `MSN_DATABASE_URL` | `postgresql://msn:msn_dev_password@localhost:15432/msn` | |
| `MSN_DB_APP_ROLE` / `MSN_DB_POOL_MAX` | `aeip_app` / `10` | |
| `MSN_NATS_ENABLED` / `MSN_NATS_URL` / `MSN_NATS_STREAM` | `true` / `nats://localhost:4222` / `MSN_EVENTS` | stream created with subjects `msn.>` if missing |
| `MSN_OUTBOX_INTERVAL_MS` / `MSN_OUTBOX_BATCH` | `1000` / `100` | |
| `MSN_OUTBOX_MAX_ATTEMPTS` / `MSN_OUTBOX_BACKOFF_BASE_MS` / `MSN_OUTBOX_BACKOFF_MAX_MS` | `10` / `1000` / `300000` | failed rows retry with exponential backoff (the tenant stream waits); after max attempts the row moves to `events.outbox_dead_letters` (metric `msn_outbox_dead_lettered_total`, error log) and the stream continues. Admin: `GET /v1/admin/outbox/dead-letters`, `POST /v1/admin/outbox/dead-letters/{id}:requeue`, tRPC `outbox.deadLetters` / `outbox.requeue` |
| `MSN_INBOX_SWEEP_INTERVAL_MS` | `60000` | also drives the lease reaper (15 s) and the autopilot decider |
| `MSN_AUTOPILOT_ENABLED` | `true` | autopilot (console Autonomous mode, `src/inbox/autopilot.ts`): the inbox sweep decides open Inbox items of work items with `autopilot = true` (questions → recommended option as `[autopilot assumption]`, single-approver approvals → approved, escalations → recommended/retry/replan; SE4 / two-person approvals stay human) |
| `MSN_AUTOPILOT_GRACE_SEC` | `45` | minimum Inbox item age before autopilot decides it (a chat assistant / human may answer first) |
| `MSN_AUTOPILOT_MAX_RETRIES` | `3` | autopilot escalation decisions per work item; then `cancel` when offered (`autopilot.gave_up`) |
| `MSN_PROTO_DIR` | repo `api/proto/` | |
| `MSN_GUARD_ADDR` / `MSN_ORCHESTRATOR_ADDR` / `MSN_GRPC_CLIENT_DEADLINE_MS` | `localhost:50091` / `localhost:50101` / `2000` | |
| `MSN_GRPC_TOKEN` | – | inbound gRPC bearer token (required in staging/prod) |
| `MSN_TOOL_GATEWAY_GRPC_TOKEN` | – | outbound bearer sent to the Tool Gateway (required, non-dev, in staging/prod — the gateway refuses unauthenticated gRPC there) |
| `MSN_BLOB_DRIVER` | `s3` | `s3` or `fs` (`MSN_BLOB_FS_ROOT`, default `.data/blobs`) |
| `MSN_S3_ENDPOINT` / `MSN_S3_PUBLIC_ENDPOINT` / `MSN_S3_BUCKET` / `MSN_S3_REGION` / `MSN_S3_ACCESS_KEY` / `MSN_S3_SECRET_KEY` | `http://localhost:58333` / – / `msn-evidence` / `us-east-1` / `msn` / `msn_dev_password` | bucket auto-created |
| `MSN_S3_OBJECT_LOCK` / `MSN_S3_PRESIGN_TTL_SEC` | `false` / `900` | send S3 Object Lock headers (needs a lock-enabled bucket) |
| `MSN_AUDIT_EXPORT_INTERVAL_MS` / `MSN_AUDIT_EXPORT_SEAL_SEC` / `MSN_AUDIT_EXPORT_MAX_ENTRIES` | `3600000` / `300` / `5000` | audit export loop (0 = off; off in test): sealed event-log segments (all entries older than the seal window) → WORM bucket, ledger `events.audit_exports` |
| `MSN_AUDIT_EXPORT_BUCKET` / `MSN_AUDIT_EXPORT_FS_ROOT` / `MSN_AUDIT_RETENTION_DAYS` / `MSN_AUDIT_OBJECT_LOCK` | – (= `MSN_S3_BUCKET`, keys `audit/<tenant>/…`) / `.data/audit` / `2555` / `false` | audit segment store; production: a dedicated Object Lock bucket (S3 via `MSN_S3_*` creds, or fs when `MSN_BLOB_DRIVER=fs`); Object Lock COMPLIANCE retention when true (SeaweedFS dev: retention recorded as metadata). The event log is append-only in the DB (migration 0058: no UPDATE/DELETE/TRUNCATE, controlled chain-head advance) |
| `MSN_OIDC_ISSUER` / `MSN_OIDC_JWKS_URI` / `MSN_OIDC_AUDIENCE` | – | JWKS defaults to `<issuer>/.well-known/jwks.json` |
| `MSN_OIDC_TENANT_CLAIM` / `MSN_OIDC_ROLES_CLAIM` | `msn_tenant` / `roles` | |
| `MSN_AUTH_DEV_TOKENS` | – | `token=tenant:principal:role1|role2,…` (local/dev/test only) |
| `MSN_SERVICE_TOKEN` | – | service principal; tenant via `x-msn-tenant`; only on opted-in routes |
| `MSN_POLICY_TIMEOUT_MS` / `MSN_POLICY_GUARD_TIMEOUT_MS` | `250` / `1500` | per-policy timeout (guard-backed policies use the latter) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` (/ `_TRACES_ENDPOINT`) | unset ⇒ tracing off (no-op) | OpenTelemetry tracing (`src/tracing.ts`): gRPC/HTTP/pg/fetch auto-instrumentation + policy / gate / inbox / event-append / NATS-publish spans, W3C propagation. Also `OTEL_EXPORTER_OTLP_PROTOCOL` (`http/protobuf` \| `grpc`), `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` (`msn-platform`), `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_TRACES_SAMPLER(_ARG)` — see docs/modules/observability.md |

## Data

Uses tables of `0000`–`0009`; `db/postgres/migrations/0010_platform.sql` adds `work.plan_approvals`, `work.orchestrations`,
`policy.bundle_settings` and indexes. AC binding targets are spec-qualified: `target_kind=acceptance_criterion`,
`target_id=<specId>:<acId>`.

## Deviations / gaps

- No CEL expression engine: the v2 YAML rules became typed policy classes; tenants tune typed parameters only.
- Memory / skills endpoints of docs/08 §9 (`/v1/memory*`, `/v1/skills*`) are not served here (memory lives in the
  Python AI service; no gRPC contract for proxying exists yet). SSE for `/v1/tasks/{id}/events` is offered as polling (`?after=seq`).
- Steering (`:steer`) records an intervention and emits `task.steer_requested` (NATS) — there is no orchestrator/harness RPC for it.
- `core.projects.project_id` is globally unique (0000), so two tenants cannot use the same project id.
- Specs created by the Go orchestrator live in the AI service: the platform derives G1 from `spec_replay` evidence and
  task ACs from `acceptance_refs` (min proof level = tier floor). Work-item G6 without a platform spec checks production
  evidence only (ACs are proven per task by G3).
- Unknown agent roles in orchestrator plans map to `developer` (original role kept in the title).
- Inbound gRPC auth is a shared bearer token until mTLS; tenancy on gRPC comes from the request scope (internal callers).

## Integration notes (system integration, 2026-12)

- **Approval re-evaluation (harness convention):** `PolicyService.Evaluate` with `args.__msn_approval = {inbox_item_id, approval_key}`
  evaluates the call normally (a fresh `deny` always wins); an `ask` is then resolved from the Inbox: approved approval bound to the
  same action/capability and the same `args.args` hash ⇒ `allow`, logged as a NEW decision (`decided_by=human`,
  `deciding_policies=[ask:<original>, inbox:<item>]`, label `approval:inbox`) that the Tool Gateway accepts as a single-use token;
  pending ⇒ `ask`; rejected/expired/cancelled/mismatched/unknown ⇒ `deny` (`PgApprovalLookup`, `src/policy/policy.service.ts`).
- **Harness evidence envelopes** (`{kind, task_id, …, produced_by:"harness", data}`) are mapped to typed evidence
  (`grpc/server.ts harnessEvidence`): `check_result` → method from the check id (`lint`, `typecheck`, `unit|unit_tests → unit_test`,
  `integration… → integration_test`, `evidence_review → review`, …), `result` as observed, `authority=our_run`, bound to the task
  (proof) and, for `<check>:<acId>`, to the spec-qualified AC `<specId>:<acId>`. Attestation / entropy / completion are
  supporting evidence (completion is `derived`, never a proof).
- **EvaluateGates with check ids:** gate names that are not G0–G6/GD (`lint`, `unit:AC-1`, or `check:<id>`) are answered from
  `check_result` evidence bound to the task (`not_run` when absent; only a current trustworthy pass is `passed`).
- **Pre-production G6:** for tiers whose profile does not require G6 (T0–T2) and an AI-held spec, work-item G6 passes when every
  task of the plan is completed with passing latest task gates; production evidence is still honoured and T3+ still need it.
- **Staleness:** a passed gate is no longer made stale by additional *passing* proof bound later (e.g. the verifier task
  re-proving the same AC); counterevidence, non-passing evidence or any new evidence for a non-passed gate still stale it.
- **Inbox → workflow signals:** `spec:` approvals signal `spec_approved`, `plan:` approvals `plan_approved`, other approvals
  `approval_decided`; question answers signal `answer` and escalation resolutions `approval_decided` — all keyed with
  `inbox_item_id` and carrying `decision`/`approved`/`comment`/`answer` as the Go workflow expects.

## Architecture & Diagrams (`src/architecture/`, docs/modules/architecture.md)

- `ArchitectureModule` (imported by `AppModule`): `ArchitectureService` (documents with immutable content-hashed versions, server-side
  diff, ADR lifecycle, component → code links), REST controller `/v1/architecture/*`, tRPC sub-router `architecture.*`
  (`src/trpc/architecture.router.ts`, built from the root router's exported `t`/`authed`/`withRoles` kit; the service is looked up
  per app through `src/architecture/registry.ts`), and the gRPC client of the Python Architect Agent
  (`msn.ai.v1.ArchitectureService`, token `ARCHITECTURE_AI` — override in tests).
- Approvals: T2+ document versions and ADR acceptance go through the Inbox (`architecture:version:<doc>@<v>`, `adr:accept:<adr>`);
  decided approvals are applied by an `approval.decided` subscription and idempotently on every read.
- RBAC: viewer reads; member creates/edits documents, versions, proposed ADRs, links and runs generate/draft; lead/approver/admin
  request ADR acceptance, deprecate, lower a T2+ tier or archive. RLS on every `arch.*` table (forced), content immutability by grants.
- Env: `MSN_ARCH_AI_ADDR` (default `localhost:50051`), `MSN_ARCH_AI_DEADLINE_MS` (default 30000).
- Tests: `test/architecture.test.ts`, `test/architecture.int.test.ts` (Postgres + fake agent over real gRPC).

## Administration (`src/admin/`, docs/modules/admin.md)

Users, teams, per-project role bindings (user | team), SSO (OIDC code + PKCE) with server-side sessions, API tokens /
service accounts, and the tenant integration registry. Migration `0022_admin.sql` (schema `admin`, RLS forced).
REST `/v1/admin/**` + public sign-in `/v1/auth/**`; tRPC `admin.*` (`src/trpc/admin.router.ts`).

- `AdminModule` registers an `AuthExtension` on the `Authenticator`: opaque `msnses.…` sessions (max age, idle timeout,
  revocation) and `msnpat.…` API tokens (scopes ∩ owner roles), and resolves dev-token / JWT identities against the
  directory (claims ∪ bindings; deactivated users refused; `MSN_ADMIN_ROLE_CACHE_MS` cache). Dev tokens keep working.
- Guardrails: last tenant admin cannot be removed (`409 LAST_ADMIN`), no self-elevation (`403 SELF_ELEVATION`); every
  change = hash-chained `admin.*` event + `admin.audit_log` row.
- Secrets (SSO client secret, integration credentials) are write-only and envelope-encrypted (AES-256-GCM DEK wrapped
  by `MSN_ADMIN_KEK`); the API only reports `hasSecret`.
- `permissions.ts` is the server permission table rendered by the console roles matrix.
- Test connection → tool-gateway `msn.tools.v1.IntegrationAdmin` (`MSN_TOOL_GATEWAY_ADDR`, default `localhost:50081`).
- Env: `MSN_ADMIN_KEK`, `MSN_ADMIN_KEK_ID`, `MSN_ADMIN_KEK_PREVIOUS`, `MSN_ADMIN_ROLE_CACHE_MS`, `MSN_ADMIN_INVITE_TTL_SEC`,
  `MSN_TOOL_GATEWAY_ADDR`, `MSN_TOOL_GATEWAY_DEADLINE_MS`.
- Tests: `test/admin.unit.test.ts` (crypto, PKCE, permission table, claims mapping, OIDC RP vs. in-process fake IdP),
  `test/admin.int.test.ts` (Postgres: invite/activate/deactivate, last admin, self-elevation, role resolution, tokens,
  SSO flow + rejections, secret leakage, audit, cross-tenant isolation).

## Deployments (`src/deployments/`, docs/modules/deployments.md)

- `DeploymentsModule` (global, imported by `AppModule`): `DeploymentService` (environments with promotion order + protection
  rules, target config validated against the JSON Schema in `deploy.target_schemas`, releases from `releasing`/`done` work
  items, submit with pre-checks, Inbox approvals with risk summary and 2-person rule, production evidence → work items,
  rollback records, `releasing → done` fallback), REST controllers `/v1/environments`, `/v1/releases`, `/v1/deployments`,
  `/v1/deploy/*`, tRPC sub-router `deployments.*` (`src/trpc/deployments.router.ts`, API bound to the facade in
  `src/deployments/api.ts`), gRPC `msn.platform.v1.ReleaseService` (registered by `src/grpc/server.ts` when wired), and the
  release client of `OrchestratorService` (`StartRelease`, `RequestRollback`, release signals; token `RELEASE_ORCHESTRATOR_CLIENT`).
- `LifecycleService.addApprovalListener`: modules owning an approval action route final Inbox decisions themselves —
  deployments forwards `deploy:` decisions to the release workflow as `approval_decided`.
- Gate change: G5's required approval `release` is satisfied by the orchestrator's `release:<workItemId>` approval.
- RBAC: viewer reads; member creates/edits/submits/cancels releases; lead/admin manage environments; approver/lead/admin
  approve and roll back. RLS forced on every `deploy.*` table; logs append-only for `aeip_app`.
- Tests: `test/deployments.test.ts`, `test/deployments.int.test.ts` (Postgres, fake release orchestrator, real gRPC).
- SE0 triage (`src/deployments/triage.ts`): a started run that fails without an executable rollback plan
  (`verify_failed` / `deploy_failed`), or any finished rollback (`rollback_completed` / `rollback_failed`), asks the AI
  service `POST /v1/ops/triage` (verify results, logs, release change sets, rollback state) and stores the report as an
  Inbox escalation (`source: failure`, `origin: platform`, options = allowed actions + investigate, `diagnosis` = report;
  no work item/task, so resolving it never signals a workflow) + a deployment log line + event `deployment.triage_reported`.
  Proposal only, best effort (background; failures are logged). Env: `MSN_OPS_TRIAGE_URL` (default
  `http://localhost:8090` in local/dev, empty = off; off in test unless `DEPLOYMENT_TRIAGE_CLIENT` is overridden),
  `MSN_OPS_TRIAGE_TOKEN` (default `MSN_SERVICE_TOKEN`), `MSN_OPS_TRIAGE_TIMEOUT_MS` (60000). `MSN_OPS_TRIAGE_GRPC=1` switches to
  `msn.ai.v1.IntelligenceService.TriageDeployment` over gRPC (`GrpcDeploymentTriageClient`, address `MSN_OPS_TRIAGE_GRPC_ADDR`,
  default `MSN_INTELLIGENCE_AI_ADDR`); HTTP stays the default. Tests: `test/deployment-triage.test.ts`, `test/deployment-triage-grpc.test.ts`.

## Harness operations (`src/harness-ops/`, docs/modules/harness.md)

- BFF for the console `/harness` over the harness-runner's `HarnessAdminService` (sessions, loop timeline, checkpoints,
  resume requests, runner health) and `HarnessService` control RPCs (Steer / Pause / Resume / Cancel / StreamEvents);
  client `harness.client.ts` (proto-loader on `harness.proto`, herr `CODE:` errors mapped to platform codes), fake
  `fake.client.ts`, DI token `HARNESS_OPS_CLIENT`.
- REST `/v1/harness/*` + tRPC `harness.*` (`src/trpc/harness-ops.router.ts`, procedure kit like `architecture`): reads for
  every role; operator actions (`:steer`, `:pause`, `:resume`, `:cancel`, `:resume-from-checkpoint`) and budget changes
  for lead/admin. Each action → `InterventionLogger` (+ `intervention.recorded`) + `harness.operator_action` BEFORE the
  call; the harness gets `user:<id>#<interventionId>` and journals that intervention instead of recording it twice.
  Resume uses the task's current live lease token (never one from the operator).
- Live updates: `HarnessEventBridge` (StreamEvents → cursor buffer; poll `GET /v1/harness/sessions/{id}/events?after=`
  like `tasks.events`, or SSE `GET /v1/harness/sessions/{id}/stream`).
- Budgets: `budgets.ts` over `BudgetManager` (new `setLimits`, `budget.limits_changed`); above the risk-tier default
  (`tier-defaults.ts`, parity-tested against the planner) ⇒ Inbox approval `harness.budget.raise` + row in
  `exec.harness_budget_requests` (migration 0020); applied by the `approval.decided` hook / on read.
- Policy views: `policy-matrix.ts` runs the tenant's code-defined policies per tier (allow/ask/deny/transform) and derives
  the human approval points.
- Env: `MSN_HARNESS_ADDR` (default `localhost:50061`), `MSN_HARNESS_DEADLINE_MS` (default 5000; Pause waits ≤ 65 s).
- Tests: `test/harness-ops.test.ts` (unit + in-process gRPC server), `test/harness-ops.int.test.ts` (Postgres, RBAC, RLS).

## Code & Reviews (`src/reviews/`, docs/modules/reviews.md)

- Change sets from the harness workspace diff (`workspace_diff` evidence → CAS artifact, ingested by an in-process
  `evidence.created` hook), GitHub PRs (Tool Gateway `pr.get` / `pr.files`) or a pasted diff; revisions; server-side
  unified-diff parser (`diff.ts`: files → hunks → numbered lines, patch application for findings).
- Threads (anchored to revision/file/line/side), decisions with risk-tier approval rules (`rules.ts`: T2+ human approver,
  T3+ two distinct approvers, never the author, never an agent), Code Review Agent runs (`msn.review.v1` on the AI service),
  findings apply (proposed revision, human confirmation) / reject (reason → memory feedback).
- **Evidence producer for G4/GD**: each review check (`secret_scan`, `sca`, `sast`, `docs_links`, `api_docs_sync`) is
  recorded as typed evidence bound to the task (proof; lineage task+method; `params.check_id` = check id); an approved
  task-linked change set records `review` evidence (human_review).
- tRPC `reviews.*`, REST `/v1/reviews/...` (service token = agent: comment / request changes / propose, never approve).
- Schema `review` (migration `0018_reviews.sql`, RLS forced). Env: `MSN_REVIEW_AI_ADDR` (50051), `MSN_REVIEW_TOOL_GATEWAY_ADDR`
  (50081), `MSN_REVIEW_DEADLINE_MS` (120000).
- Tests: `test/reviews-diff.test.ts`, `test/reviews-rules.test.ts`, `test/reviews.int.test.ts`, `test/reviews.api.int.test.ts`.

## Context & Models module (`src/context-models`, console `/context-models`)

See `docs/modules/context-models.md`. REST `/v1/context-models/*` + tRPC `contextModels.*` (templates, manifests, preview,
models registry + routing changes, providers, tools, usage). Clients (module-local config): AI
`ContextInspectionService` (`MSN_CONTEXT_AI_ADDR`), Model Gateway admin HTTP (`MSN_MODEL_GATEWAY_URL`,
`MSN_MODEL_GATEWAY_TOKEN`), Tool Gateway Catalog (`MSN_TOOL_GATEWAY_ADDR`); tokens `CM_AI`, `CM_GATEWAY`, `CM_TOOLS`,
`CM_USAGE` are overridable in tests. Production routing changes and (when `MSN_ENV=prod`) provider credential changes go
through an Inbox approval and are applied by the in-process `approval.decided` hook. Tests: `test/context-models.test.ts`,
`test/context-models.int.test.ts`.
