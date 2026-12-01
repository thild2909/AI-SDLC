# harness-runner (Go) — MSN Meta-Harness runtime

Serves `msn.harness.v1.HarnessService` (api/proto/msn/harness/v1/harness.proto). The orchestrator / LangGraph node says
"Execute T as role"; the harness compiles the Task Contract, provisions an **attested** sandbox, runs a vendor agent
(Claude Code / Codex / mock) through the **Observe → Reason → Act → Verify → Attribute → Recover** loop
(docs/06 §5) and returns an outcome with evidence ids. It **never** sets Completed: the best outcome is
`OUTCOME_READY_FOR_VERIFICATION`; only the orchestrator completes a task after independent gates.

Reference design: `../../../docs/architecture/06-harness-reference-architecture.md`, `03-target-architecture.md` §7–8,
`04-infrastructure.md` §5. Logic ported from `aeip/packages/{harness-core,adapters,sandbox,hooks}` (v2, archived in `archive/aeip-v2.bundle`) and
`apps/harness-runner`.

## Layout

| Path | What |
|---|---|
| `cmd/harness-runner` | gRPC server (50061) + gRPC health + reflection, Prometheus `/metrics` `/healthz` `/readyz` (9464), native hook endpoint (8461), SIGTERM drain |
| `cmd/conformance` | adapter capability conformance bench (PASS / DRIFT / FAIL); offline with recorded streams, `-live` with real CLIs |
| `cmd/hook-shim` | Claude Code hook shim baked into sandbox images (stdin JSON → harness → exit code / JSON), fail-closed; `--print-settings` emits `.claude/settings.json` hooks |
| `internal/contract` | Task Contract Compiler: validation, BLOCKED_SPEC without acceptance criteria, tier profiles (autonomy cap, checks, entropy thresholds, repair loops, SLA, protected paths, forbidden actions), `contract_hash = sha256(canonical JSON)`; idempotent |
| `internal/loop` | Loop Controller, breakers & budget, recovery planner, completion guard, built-in hooks, composite tools (sandbox-local + Tool Gateway) |
| `internal/adapters` | Executor contract (capabilities manifest + `RunTurn` event channel), Claude Code (`claude -p --output-format stream-json --verbose`, `--resume`, allowed tools, model), Codex (`codex exec --json`), MockExecutor + adversarial scripts, robust stream parsers, conformance bench |
| `internal/sandbox` | Sandbox Manager, attestation, profiles, `DockerDriver` (Engine API), `K8sJobDriver` (documented stub, fails closed), `LocalDriver` (explicit dev flag), `FakeDriver`, in-sandbox process spawner, git workspace |
| `internal/state` | Hash-chained append-only journal, checkpoints, fencing, side-effect ledger, session registry; `PgStore` (RLS) + `MemStore` |
| `internal/hooks` | Neutral hook taxonomy, registry (id, version, fail mode, profile, timeout, owner, priority, protected), dispatcher, Claude Code wire protocol + decision mapping, HTTP endpoint, shim logic |
| `internal/router` | Explainable model router (role, risk, size, failures ⇒ tier ⇒ model; tenant allowlist searched upward first) |
| `internal/replay` | Rebuilds a session from its journal and re-runs it against the MockExecutor; decision-trace diff detects harness regressions |
| `internal/clients` | Narrow interfaces + gRPC implementations + fakes for every sibling service |
| `internal/service` | HarnessService implementation, session registry, event bus (StreamEvents), metrics, drain |
| `../../../db/postgres/migrations/0015_harness.sql` | `exec.harness_sessions`, `exec.side_effects` (RLS, idempotent) |

## Behaviour (invariants enforced in code, each covered by tests)

* **No attested sandbox ⇒ no execution.** Attestation = sha256(canonical {image digest, profile hash, policy bundle
  hash, driver, isolation, kernel, sandbox/tenant/task, expiry}), optionally HMAC-signed. Checked at start, at
  resume, before every turn and on every sandbox exec. Missing/tampered/foreign/expired ⇒ `SANDBOX_NOT_ATTESTED`
  (refuse at start, pause mid-run). `isolation=none` needs `MSN_HARNESS_ALLOW_UNISOLATED=true` and is still refused
  by the verifier unless explicitly allowed.
* **Tool input schemas:** every sandbox-local tool declares an input schema (`ToolDescriptor.Input`: required fields,
  JSON types, size bounds — `loop/toolschema.go`). A harness-mediated call is validated *before* the permission
  pipeline; invalid ⇒ `denied` result with code `BAD_INPUT`, a field-by-field message and structured `output`
  (`violations`, `input_schema`); never executed, never sent to policy, no attribution / repair attempt.
* **Permission boundary:** every harness-mediated tool call: describe (unknown ⇒ deny) → allowed capabilities →
  `tool.before` hooks (autonomy guardrails, compound shell split) → `file.before_write` (protected / ownership paths)
  → `guard.AnalyzeShell` for shell commands → `PolicyService.Evaluate(TOOL_CALL)`; strictest verdict wins. Deny ⇒ fed
  back to the agent, never executed; ask ⇒ `InboxService.RequestApproval` + pause checkpoint; errors fail closed.
  Native (vendor-executed) tools: the hook shim calls the same pipeline; the loop audits every request and escalates
  a *hook coverage breach* if a denied call still ran.
* **Execution:** sandbox-local tools (`fs.read|list|write`, `shell.exec`, `check.run`, `test.run`) run inside the
  sandbox; everything else goes through `ToolGateway.Invoke` with idempotency key + fencing token + policy decision id.
  SE2+ calls take a `pre_side_effect` checkpoint and a side-effect ledger row first.
* **Breakers:** stall fingerprint (workspace unchanged N turns), empty turns, failing-check streak, loop cap.
  **Budget:** tokens/usd/tool calls/wall clock — `REQUEST budget.extend` policy at ≥80% (allow ⇒ ×1.5, ask ⇒ Inbox +
  pause, deny ⇒ FAILED `BUDGET_EXHAUSTED`), ≥100% ⇒ escalate `BUDGET_EXHAUSTED` without asking.
* **Completion guard:** only explicit `<msn:completion>{...}</msn:completion>` markers are claims. TODO/stub/skip/
  removed tests/protected paths (local scan + `guard.AuditEntropy`) and required checks not `passed` (`not_run ≠
  passed`) reject the claim. The claim JSON must satisfy the role's `output_schema` (`agents/roles/<role>.json`, loaded
  from `MSN_HARNESS_AGENT_ROLES_DIR`; schemas ported from `msn_ai/agents/outputs.py` except spec-body@1/work-plan@1),
  and every evidence id it cites (`evidence_refs`, `evidence[].evidence_id`, `*.evidence_ids`) must have been recorded
  for the task (journal `evidence.recorded`); unknown ids reject the claim and the feedback lists them. Then entropy
  thresholds, then `EvidenceService.EvaluateGates` (task gates G1–G3; G2 for T0).
* **Errors:** `herr` retryable class = TIMEOUT, UPSTREAM_TRANSIENT, UPSTREAM_BROKEN, RATE_LIMITED, BUSY (aligned with
  the orchestrator; `Code.RetryBackoff`: exponential, rate limit hardest, capped 60s); permission / policy / login /
  consent / approval / bad input are never retried. gRPC errors carry the typed `msn.common.v1.Error` in the status
  details (exact code + retryable flag for callers).
* **Attribution before retry:** every failure → `AttributionService.Attribute`; unavailable ⇒ escalate (no retry).
  Recovery: repair (structured JSON feedback, tool output clipped, injected context framed as data), `reset_env` for
  ENV and TEST_DEFECT, `reset_data`, `inject_context`, `switch_model`, `rebuild_context`, `fallback_backend`;
  never code repair for ENV/TEST_DEFECT/DATA/POLICY/SPEC (attributor suggestions overridden). Repair limit per tier
  and "same root cause twice without progress" / "2 failed fixes per root cause" ⇒ `InboxService.Escalate`.
* **State:** journal entries are hash-chained (canonical JSON stable across a jsonb round-trip) and fenced on every
  write; resume requires a strictly higher token; the stale holder is rejected; checkpoints (periodic,
  pre_compaction, pause, pre_side_effect) carry the workspace fingerprint; resume replays journaled tool results and
  reconciles pending ledger rows via `ToolGateway.Reconcile` (re-invoking only with the *same* idempotency key).
* **Memory:** `MemoryService.Retrieve` at task.start (framed as data), failure memory on errors,
  `CaptureTaskEnd` at task.end. **Interventions** (steering, approval, rejection, clarification, cancel) are recorded
  via `InboxService.RecordIntervention` and journaled.
* **SIGTERM:** readiness → NOT_SERVING, new StartTask/Resume → UNAVAILABLE, running sessions pause at the next turn
  boundary (vendor turns interrupted `MSN_HARNESS_INTERRUPT_GRACE` before the deadline), pause checkpoints are written,
  then the gRPC server stops. Sessions are resumable on any runner with a higher fencing token.

## Run

```bash
export PATH="$PATH:/c/Program Files/Go/bin"
cd services/execution-plane/harness-runner
go run ./cmd/harness-runner                       # needs pinned images, Postgres, Docker and sibling services
go run ./cmd/conformance                          # offline adapter bench
go run ./cmd/hook-shim --print-settings -profile standard
# dev smoke without siblings/Docker:
MSN_HARNESS_SANDBOX_DRIVER=fake MSN_HARNESS_ALLOW_MOCK=true MSN_DATABASE_URL=memory go run ./cmd/harness-runner
```

Tests: `go vet ./... && go test ./... && go test -tags integration ./...` (integration uses the compose Postgres on
`localhost:15432` — applies `0015_harness.sql` idempotently — and the local Docker daemon with `alpine:3.20` and
`alpine/git:latest`).

## Environment

| Var | Default | Meaning |
|---|---|---|
| `MSN_HARNESS_PORT` / `MSN_HARNESS_METRICS_PORT` / `MSN_HARNESS_HOOK_PORT` | 50061 / 9464 / 8461 | listeners |
| `MSN_HARNESS_HOOK_PUBLIC_URL` | `http://host.docker.internal:8461` | hook endpoint as reachable from the sandbox (through the egress proxy) |
| `MSN_DATABASE_URL` | compose Postgres | `memory` = in-memory store (requires `MSN_HARNESS_ALLOW_MOCK`) |
| `MSN_PLATFORM_GRPC_ADDR` / `MSN_TOOL_GATEWAY_GRPC_ADDR` / `MSN_GUARD_GRPC_ADDR` / `MSN_AI_GRPC_ADDR` | 50071 / 50081 / 50091 / 50051 | siblings (`off` disables) |
| `MSN_HARNESS_RPC_TIMEOUT` | 10s | per-call timeout (×5 tool gateway, ×3 context/attribution) |
| `MSN_HARNESS_SANDBOX_DRIVER` | docker | docker · k8s (stub) · local (needs `MSN_HARNESS_ALLOW_UNISOLATED`) · fake (needs mock flag) |
| `MSN_HARNESS_IMAGE_<PROFILE>` | — | pinned image per profile, e.g. `MSN_HARNESS_IMAGE_DEV_BUILD=reg/img@sha256:…` |
| `MSN_HARNESS_ALLOW_WEAKER_ISOLATION` | false | accept runc containers for microvm profiles (local dev) |
| `MSN_HARNESS_DOCKER_RUNTIME` / `MSN_HARNESS_PROXY_NETWORK` / `MSN_HARNESS_EGRESS_PROXY_URL` | — | kata-runtime ⇒ microvm; proxy network + URL for `network=proxy` profiles (else `none`) |
| `MSN_HARNESS_WORKSPACE_ROOT` | — | host dir bind-mounted at `/workspace` (`<root>/<tenant>/<task>`); empty ⇒ tmpfs workspace |
| `MSN_HARNESS_ATTESTATION_KEY` | — | HMAC key for attestation signatures |
| `MSN_HARNESS_POLICY_BUNDLE_HASH` | dev-bundle | policy bundle hash bound into attestations |
| `MSN_HARNESS_DEFAULT_ADAPTER` / `MSN_HARNESS_DEFAULT_PROFILE` | claude-code / dev-build | |
| `MSN_HARNESS_ALLOW_MOCK` | false | allow the mock adapter |
| `MSN_HARNESS_ALLOWED_MODELS` | — | tenant data-policy allowlist (comma) |
| `MSN_HARNESS_MAX_SESSIONS` / `MSN_HARNESS_CHECKPOINT_EVERY_TURNS` | 4 / 5 | |
| `MSN_HARNESS_SHUTDOWN_GRACE` / `MSN_HARNESS_INTERRUPT_GRACE` | 60s / 15s | SIGTERM drain |
| `MSN_HARNESS_AGENT_ROLES_DIR` | — | `agents/roles` dir: role → `output_schema` for completion-claim validation (unset ⇒ only citations are checked) |
| `MSN_HARNESS_VALIDATE_LEASE` | true | `WorkService.ValidateFencing` (cached 5s) in addition to the DB fence |
| `MSN_HARNESS_EGRESS_ORG` / `MSN_HARNESS_PREVIEW_HOST` / `MSN_HARNESS_CLOUD_API_HOST` | — | egress rule variables (org is taken from `repo_ref` when present) |

Metrics: `msn_harness_dispatch_backlog` (KEDA signal), `msn_harness_sessions{state}`, `msn_harness_capacity`,
`msn_harness_session_outcomes_total{outcome}`, `msn_harness_turns_total`, `msn_harness_tool_calls_total{result}`,
`msn_harness_attributions_total{class}`, `msn_harness_breaker_trips_total{kind}`,
`msn_harness_completion_rejections_total`, `msn_harness_checkpoints_total{kind}`, `msn_harness_interventions_total{type}`.

## Contract with sibling services (what they must implement)

* **PolicyService.Evaluate** — phases `AGENT_START` (capability/action `agent.start`), `TOOL_CALL` (capability =
  action = neutral capability, `resource` `file:<path>` or `capability:<cap>`, `side_effect_class`, `args` =
  `{call, args, tool_id}`), `REQUEST` with action `budget.extend` (`args` = `{dimension, pct, usage, limits}`).
  **Approval re-evaluation:** after an `ask`, the harness calls `InboxService.RequestApproval` and pauses; on resume it
  re-evaluates the same call with `args.__msn_approval = {inbox_item_id, approval_key}` and expects `allow` once
  approved (via `ResolveAsk`), `deny` if rejected, `ask` while pending. Errors / unknown verdicts are treated as deny.
* **EvidenceService** — `Record` (kinds `sandbox_attestation`, `check_result`, `entropy_report`, `harness_completion`;
  payload `{kind, task_id, work_item_id, contract_hash, produced_by:"harness", session_id, agent_run_id, data, at}`);
  `EvaluateGates(gates=[G1,G2,G3]|[G2])` at completion and `EvaluateGates(gates=<check ids>)` for required checks not
  run in-session (status `passed` counts).
* **InboxService** — `Ask` (needs_input), `RequestApproval` (policy ask, budget extension, AGENT_START ask),
  `Escalate` (diagnosis `{kind, attribution_id, evidence_ids, attempts, turns, history, …}`), `RecordIntervention`
  (`{intervention_id, tenant_id, task_id, work_item_id, type, actor, reason_code, linked_attribution?, created_at}`).
  Answers to `Ask` are delivered by the orchestrator through `HarnessService.Steer` followed by `Resume`.
* **EventService.Append** — envelopes `harness.*`, `tool.*`, `completion.*`, `failure.attributed`,
  `entropy.reported`, `checkpoint.created`, `budget.threshold_reached` (`actor=system:harness`,
  `correlation_id=session`, `execution_id=agent_run_id`); the platform fills the hash chain.
* **WorkService.ValidateFencing** — lease check for the current token.
* **ToolGateway** — `Catalog` at session start (capabilities not in the catalog are denied), `Invoke` with
  `idempotency_key`, `fencing_token`, `policy_decision_id` (must deduplicate by key and reject stale tokens),
  `Reconcile(idempotency_key)` returning `NOT_FOUND` when unknown.
* **GuardService** — `AnalyzeShell(command, autonomy, protected_paths)` ⇒ verdict allow|ask|deny,
  `side_effect_class`; `AuditEntropy(unified_diff, thresholds, protected_paths, ownership_paths)` with blocking
  dimensions `todo_stub` / `test_weakening` / `residue` treated as completion blockers.
* **ContextService.Assemble** — `{contract, profile, token_budget, instruction_delivery}`; for `inject_context`
  recovery `{profile:"deep", touched_paths: refs}`; slots are framed as data.
* **MemoryService** — `Retrieve(profile_id=memory_profile, query=goal)` at start, `Retrieve(components=["failure"])`
  on errors, `CaptureTaskEnd(outcome, evidence_ids, episode)`.
* **AttributionService.Attribute** — request carries `check_results` structs tagged `source` (`guard` | `gates` |
  `entropy` | `checks`), `error_text/error_code`, fingerprints and history; must return `failure_class`, `confidence`,
  `root_cause`, `root_cause_key` (stable per cause), `recovery_kind`, `recovery_instructions`, `refs`, `escalate`.

## Deviations / known gaps

* `K8sJobDriver` is a documented stub (fails closed with `PLATFORM_BLOCKED`).
* gRPC transport is plaintext (mTLS / workload identity are deployment-phase work).
* Steering messages queued while a session is paused live in the runner process (journaled as interventions); a
  resume on a *different* runner does not receive them — the orchestrator should re-send via Steer after Resume.
* Native Claude Code sessions need the sandbox image to contain `claude`, `/opt/msn/bin/hook-shim` and managed settings
  from `hook-shim --print-settings`, and a proxy route to `MSN_HARNESS_HOOK_PUBLIC_URL`.
* Harness maturity self-check (H0–H3) from the TS reference is not ported.

## Integration notes (system integration, 2026-12)

- **Contract-driven mock agent** (`internal/adapters/mockscript.go`, `MSN_HARNESS_MOCK_SCRIPT=contract`, default; requires
  `MSN_HARNESS_ALLOW_MOCK`): writes one file inside the ownership paths, runs every required check with `test.run`
  (`check_id`), then claims completion. Scenario from the project id suffix `mock-<scenario>`: `deny` (download-and-execute
  attempt), `ask` (destructive command → approval), `slow` (side effect + long step, for crash tests). Call ids are
  deterministic per task so a resumed session replays journaled results on a restarted runner.
- **Workspace baseline** (`MSN_HARNESS_WORKSPACE_GIT_INIT=true`, dev only): host workspace dirs are `git init` + empty baseline
  commit (there is no SCM checkout yet; read-only profiles cannot init from inside). The harness' own git commands trust the
  bind-mounted `/workspace` (`safe.directory` via `GIT_CONFIG_*`, scoped to that shell).
- **Runner loss:** a session adopted from a dead runner answers `AwaitOutcome` with `OUTCOME_PAUSED`, reason `runner_lost`,
  no inbox item (resume uses the latest checkpoint). The runner takes a checkpoint right after session start
  (`Config.CheckpointAtStart`) so a crash before the first periodic checkpoint is still resumable without re-executing tools.
- Sandbox image for local runs must contain `git` (devstack pins `alpine/git` by digest).

## Operator API — `HarnessAdminService` (console "Harness", docs/modules/harness.md)

Served on the same gRPC port next to `HarnessService` (`internal/service/admin.go`, `service.NewAdmin`). Tenant-scoped
read models — nothing here executes agent work:

| RPC | Source |
|---|---|
| `ListSessions` (states / task / work item / role / adapter, paged) | `state.AdminStore.ListSessions` (Pg: `exec.harness_sessions`, RLS) + live overlay from the runner |
| `GetSession` | journal → loop steps (tool calls with policy / guard / hook decisions, durations, `exec.tool_invocations` latency), loop phase, checkpoints, budget meter (checkpointed budget state, loop cap), sandbox (live manager or journal) + attestation verification, attributions, entropy, interventions, `state.VerifyChain`, `replay.DecisionTrace` |
| `ListCheckpoints` | `exec.checkpoints` of the session's agent runs; only the latest of a paused/escalated session is resumable |
| `ResumeFromCheckpoint` | records `exec.harness_resume_requests` (migration 0020); preflight `sandbox.Manager.CanProvision` (no attestable sandbox ⇒ `SANDBOX_NOT_ATTESTED`); honoured by `Service.Resume` (`honourResumeRequest`) or immediately with a strictly higher token |
| `GetRunnerHealth` | capacity / backlog / drain, the caller tenant's sessions by state, drivers, profiles (attestable?), hook registry manifest |

Interventions pre-recorded by the platform carry the actor suffix `#iv_<id>` (`loop.SplitActor`): the harness journals
them under that id and does not call `InboxService.RecordIntervention` again. Tests: `internal/service/admin_test.go`,
`internal/state/admin_test.go`; integration (`-tags integration`): `internal/state/admin_pg_integration_test.go`,
`internal/service/admin_pg_integration_test.go` (apply `0015` + `0020` idempotently).

## Code & Reviews: `workspace_diff` evidence

At ready-for-verification the loop records `workspace_diff` evidence (`{base_commit, unified_diff, changed_files,
truncated}`; the diff is capped at 4 MiB on whole-file boundaries so it always parses). The platform stores the diff as a
CAS artifact and the reviews module turns it into a change set + review evidence for G4/GD (docs/modules/reviews.md).
Test: `internal/loop/workspace_diff_test.go`.

## Tracing (OpenTelemetry, opt-in)

Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set; then `internal/tracing`
installs an SDK TracerProvider + batch OTLP exporter (`OTEL_EXPORTER_OTLP_PROTOCOL` = `http/protobuf` (default) |
`grpc`; `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_TRACES_SAMPLER` are the
standard SDK env). Unset ⇒ global no-op provider, no stats handlers: every span call in the loop is a no-op.
Shutdown flushes pending spans after the drain.

What is traced:
- gRPC server (`HarnessService`, `HarnessAdminService`) and every sibling client (platform, tool-gateway, guard, ai) via
  `otelgrpc` stats handlers with W3C `traceparent` propagation (health probes filtered). A session runs detached from
  the StartTask/Resume RPC; it records that RPC's span context and continues the same trace.
- `harness.task.run` / `harness.task.resume` (one per run): `msn.tenant_id`, `msn.project_id`, `msn.task_id`, `msn.role`,
  `msn.risk_tier`, `msn.fencing_token`, and at the end `msn.outcome`, `msn.error_code`, `msn.turns`, `msn.attempts`,
  `msn.tokens_in/out`, `msn.cost_usd`, `msn.tool_calls`, `msn.model`, `msn.agent_run_id`, `msn.session_id`.
- `harness.turn` (one per vendor turn): turn index, model / tier, event counts, tool-call requests, completion
  claims, tokens and cost reported in the turn, executor error code.
- `harness.tool_call` (one per non-native tool call): `msn.capability`, `msn.tool_call_id`, `msn.verdict`
  (allow | ask | deny), `msn.side_effect_class`, `msn.policy_decision_id`, `msn.deny_code`, `msn.tool_status`,
  `msn.awaiting_approval`; the policy / guard / tool-gateway gRPC calls are its children.

Privacy rule (tested in `internal/loop/tracing_test.go`): no prompt, tool arguments, tool output, file content, claim
text or free-text reasons in attributes; errors are recorded by `herr` code only. See `docs/modules/observability.md`.
