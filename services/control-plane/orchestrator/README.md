# orchestrator (Go, Temporal)

Durable **work-item lifecycle** for MSN AI SDLC (docs/03 §3–6, §16; docs/00 §4–5). Temporal owns the lifecycle
(intake → … → done, waits for humans, retries, recovery); LangGraph (Python, `AgentGraphService`) owns multi-agent
coordination inside a feature run; the harness executes tasks. Workflow code does **no reasoning**: judgements come from
activities (`IntelligenceService`, `EvidenceService` gates) or humans (signals).

Serves `msn.orchestrator.v1.OrchestratorService` (gRPC, port 50101). Calls `msn.ai.v1.IntelligenceService`,
`AgentGraphService`, `MemoryService` and `msn.platform.v1.WorkService`, `EvidenceService`, `InboxService`, `EventService`.

## Run

```bash
export PATH="$PATH:/c/Program Files/Go/bin"
cd services/control-plane/orchestrator
go run ./cmd/orchestrator all      # worker + gRPC facade (default)
go run ./cmd/orchestrator worker   # Temporal worker only (task queue msn-orchestration) + LeaseRecovery cron
go run ./cmd/orchestrator server   # OrchestratorService facade only
```
Health and metrics are served on `:9464`: `/healthz`, `/readyz`, `/metrics` (Prometheus). The gRPC server also
registers `grpc.health.v1`.

## Test

```bash
go vet ./... && go test ./...                  # unit: domain, activities, server, workflow (testsuite) + replay
go test -tags integration ./...                # real Temporal at localhost:7233 (docker compose) + fake AI/platform
MSN_WRITE_REPLAY_HISTORY=1 go test -tags integration ./internal/integration/...   # refresh workflows/testdata histories
```

## Environment

| Var | Default | Meaning |
|---|---|---|
| `MSN_ORCHESTRATOR_PORT` | `50101` | gRPC OrchestratorService |
| `MSN_ORCHESTRATOR_METRICS_PORT` | `9464` | health + Prometheus |
| `MSN_TEMPORAL_ADDRESS` / `MSN_TEMPORAL_NAMESPACE` | `localhost:7233` / `default` | Temporal |
| `MSN_ORCHESTRATOR_TASK_QUEUE` | `msn-orchestration` | worker task queue |
| `MSN_AI_ADDR` | `localhost:50051` | Intelligence / AgentGraph / Memory |
| `MSN_PLATFORM_ADDR` | `localhost:50071` | Work / Evidence / Inbox / Event |
| `MSN_LEASE_RECOVERY_CRON` | `* * * * *` | LeaseRecovery cron; empty disables |
| `MSN_ORCHESTRATOR_CALL_TIMEOUT` | `25s` | per-RPC deadline inside activities |
| `MSN_WI_ANSWER_TIMEOUT` / `MSN_WI_APPROVAL_TIMEOUT` / `MSN_WI_ESCALATION_TIMEOUT` | `24h` / `48h` / `72h` | human waits |
| `MSN_WI_GRAPH_POLL_INTERVAL` / `MSN_WI_GRAPH_RUN_TIMEOUT` | `5s` / `4h` | AwaitGraph poll + heartbeat basis |
| `MSN_WI_LEASE_TTL_SEC` | `90` | lease TTL (renewed every TTL/3 while the graph runs) |

Timeouts/bounds are copied into each workflow's input at submit time (a running workflow keeps its values).

## Layout

```
cmd/orchestrator/          single binary: worker | server | all
internal/domain/           pure rules (deterministic): tier profiles, gate invariant, ownership, plan critic, frontier
internal/model/            workflow/activity/signal/query types
internal/activities/       gRPC-client activities, error classification, AwaitGraph (heartbeat + lease renewal), lease sweeper
internal/workflows/        WorkItemLifecycle, LeaseRecovery; tests (testsuite) + replay of recorded histories
internal/server/           OrchestratorService facade
internal/app/ config/ telemetry/   wiring, env config, health/metrics
internal/fakes/            scriptable fake AI + platform gRPC servers (unit: bufconn, integration: TCP)
internal/integration/      `integration` build tag: real Temporal + worker + facade + fakes
```

## Workflow `WorkItemLifecycle` (id `wi-<tenant>-<workItemId>`)

```
SubmitWorkItem ─▶ [intake] AssessRisk → tier + autonomy cap (min(AI, tier max)) ─ event risk.assessed
   WI: intake→discovery→clarifying
   [discovery] Discover → brief; T3+ (G0 tiers): RecordDiscoveryBrief (`discovery_brief` evidence) → RequestApproval
        (discovery_signoff:) → approved → EvaluateGates[G0] (ready brief ∧ approved sign-off ∧ no blocking unknown, or a
        valid waive:G0) → passed: WI discovery→clarifying with reason `g0_passed` (platform-guarded); not passed →
        Escalate (retry/cancel) → retry re-checks G0, else re-discovers with the blockers + comment (≤3 rounds)
 ┌▶ [clarifying] Clarify(answered) ─ ambiguity ≤ min(tier threshold, AI threshold) and no blocking question? ──yes──┐
 │      no → InboxService.Ask (≤4 Qs, blocking first) → wait `answer` (AnswerTimeout → Escalate → EscalationTimeout   │
 │           → expired/rejected); max rounds → Escalate + rejected                                                    │
 │  [specifying] DraftSpec → ReplaySpec → EvidenceService.Record + EvaluateGates[G1]  ◀────────────────────────────────┘
 │      G1 = replay ≥ 0.8 ∧ no blocking open question ∧ platform G1 passed; fail → gaps become blocking questions ─┐
 └──────────────────────────────────────────────────────────────────────────────────── (≤ MaxSpecAttempts) ◀─────┘
    [awaiting_spec_approval] T1+: RequestApproval(spec:) → wait `spec_approved` (timeout → Escalate → expired)
        rejected → feedback appended to answers → re-clarify/re-draft (bounded) ; T0: auto (rule)
   WI: →specified
    [planning] PlanWork → domain.ValidatePlan (DAG, AC coverage, ownership, contract-first + consensus for T3+)
        invalid → re-plan (≤ MaxPlanAttempts) → Escalate + failed ; valid → UpsertPlan (sealed, plan_hash)
    [awaiting_plan_approval] T2+: RequestApproval(plan:) → wait `plan_approved` ; T0–T1: auto (event approval.decided)
   WI: →planned→in_progress
    [in_progress] RunFeatureGraph ⟲ { running → AwaitGraph (heartbeats, renews leases; lost lease → recovering)
                                      interrupted → handle nodes (plan order):
                                         needs_input        → Ask + wait `answer`
                                         (lease_expired signals → recovering, revoked)
                                         awaiting_verification → EvaluateGates(task gates) → domain.EvaluateGates
                                             pass → TransitionTask(completed, actor=orchestrator, gate_summary_hash)
                                             fail → needs_fix (new token next time) ; attempts ≥ limit → escalated
                                                    → Escalate + wait `approval_decided` retry|cancel
                                         lease_requested    → CanLease (deps completed, ownership) → ClaimTask
                                      → ResumeGraph{leases, denied, verdicts, answers, revoked}
                                      failed → restart (bounded) → Escalate + decision ; completed → all tasks verified? }
   WI: →verifying→awaiting_approval
    [awaiting_approval] SE3/SE4 or tier ≥ T2: RequestApproval(release:, SE, two_person_rule) → wait `approval_decided`
        not approved → WI in_progress, status changes_requested ; else auto (rule)
   WI: →releasing ; EvaluateGates[G5 (T2+), G6] → fail: WI rolled_back ; pass: WI done
    [done] MemoryService.Consolidate(incremental, best effort) → event work_item.done

 `cancel` signal / Temporal cancel at any point → compensation (disconnected ctx): ResumeGraph{command:cancel},
 TransitionTask(cancelled) for held tasks (releases leases), WI cancelled, event work_item.cancelled.
```

Final statuses: `done | cancelled | rejected | failed | expired | changes_requested | rolled_back` (the workflow
completes normally with the status in its result; Describe works after completion).

### Signals (OrchestratorService.Signal → workflow signal)

| name | payload (`google.protobuf.Struct`) | notes |
|---|---|---|
| `answer` | `inbox_item_id?`, `question_id?`, `answer` | unkeyed answers go to the oldest open question |
| `spec_approved` | `approved: bool` or `decision`, `comment`, `inbox_item_id?` | missing decision = approved |
| `plan_approved` | same | |
| `approval_decided` | `decision: approved\|rejected\|changes_requested\|retry\|cancel`, `comment`, `inbox_item_id?` | release approvals and escalations |
| `cancel` | `reason` | any actor |
| `lease_expired` (internal) | `task_id`, `fencing_token` | sent by LeaseRecovery only; rejected by the facade |

`actor` is required. Approvals/answers from `agent:`, `harness:`, `system:`, `orchestrator:`, `graph:` actors are refused
by the facade (PERMISSION_DENIED) and ignored by the workflow (listed under `ignored_signals` in Describe).
Signals arriving early are buffered; when `inbox_item_id` is given it must match the pending item (or its escalation).

### Queries

- `describe` → `phase`, `status`, `pending_signals`, tier, autonomy, ambiguity/threshold, rounds, spec id/version,
  plan hash, graph thread, task mirror (status, attempts, token, gate summary hash), open inbox items, ignored signals.
  `OrchestratorService.Describe` returns it (`detail` = the full JSON).
- `leases` → live leases granted by this workflow (used by LeaseRecovery).

### Child workflow vs per-task activity (decision)

**Per-interaction activities, no child workflow per task.** LangGraph already holds the per-task coordination state
(checkpointer); a child workflow per task would duplicate it and create two state machines for the same node. The
lifecycle workflow keeps only the mirror needed for scheduling and invariants, and each graph interaction (lease
grant, verification, human answer) is one activity. History is bounded by `MaxGraphSteps` (200); a very large plan
should `ContinueAsNew` (not yet needed: see gaps).

### Lease / fencing

- Grant: only when the graph asks (`lease_requested`), after `domain.CanLease` (all deps completed — this is also the
  contract-first gate —, not terminal, no ownership overlap with a task holding its paths), via `WorkService.ClaimTask`
  with holder `graph:<thread>`. A new token must be strictly larger than the task's previous one.
- Renewal: `AwaitGraph` re-claims (same holder) at start and every TTL/3; a refused renewal or changed token →
  `Lost` → task `recovering` → graph told `revoked` → next request gets a NEW token.
- Verification claims for a task without a live lease are rejected (`verdict: rejected`).
- Repair (`needs_fix`) always runs under a new token. Lease grants are delivered last in an interrupt so a token is never
  handed over after it could have expired during a human wait.
- `LeaseRecovery` (cron, id `lease-recovery`): lists running lifecycles (visibility), queries `leases`, asks
  `ValidateFencing` for leases past their recorded expiry, signals `lease_expired` for dead tokens.

### Error classification (activities)

`msn.common.v1.Error` in gRPC status details wins over the status code. Retryable: TIMEOUT, UPSTREAM_TRANSIENT,
UPSTREAM_BROKEN, RATE_LIMITED, BUSY, INTERNAL (+ callee hint for NOT_FOUND/CONFLICT/PLATFORM_BLOCKED). Never retried
(non-retryable ApplicationError + `NonRetryableErrorTypes` in every RetryPolicy): PERMISSION_DENIED, POLICY_DENY,
NEED_LOGIN, BAD_INPUT, CONSENT_REQUIRED, APPROVAL_REQUIRED, BUDGET_EXHAUSTED, SANDBOX_NOT_ATTESTED, STALE_FENCING_TOKEN,
BLOCKED_SPEC — even if the callee says `retryable: true` (invariant 4). The ApplicationError type is the ErrorCode name.
A non-retryable failure ends the run `failed` with an escalation.

### Versioning

`workflow.GetVersion(ctx, "wil-baseline", DefaultVersion, 1)` is recorded at start. For any behavioural change to
running workflows add a new change id, e.g. `v := workflow.GetVersion(ctx, "wil-<change>", workflow.DefaultVersion, 1)`,
branch on it, keep the old branch until no history needs it, and refresh `internal/workflows/testdata` histories.
`TestWorkflowDeterminismReplay` replays recorded real-Temporal histories; `TestReplayDetectsNonDeterminism` proves the
check fails on a changed command sequence.

Change ids in use: `wil-g0-evaluation` (gate G0 = discovery sign-off from T3: every sign-off round's brief is recorded as
`discovery_brief` evidence, G0 is evaluated by the platform after the approval and a failing G0 escalates with retry /
cancel instead of failing the work item at once; `discovery → clarifying` then carries reason `g0_passed`, which the
platform guards on the stored G0 result); `wil-await-release`; `wil-terminal-cleanup` (every non-done terminal status — failed, rejected,
rolled_back, changes_requested — stops the graph, cancels open tasks and settles the work item: `rejected` only from
`clarifying`, `rolled_back` from `releasing`, `cancelled` otherwise, changes_requested stays `in_progress`);
`rel-approval-repoll` (ReleaseWorkflow re-reads `GetReleaseApproval` on a 1m…15m backoff when the record was
unavailable / not final); `rel-rollback-errors` (StartRollback/FinishRollback failures are recorded and escalated);
`wil-replan` (bounded re-planning during execution: a SPEC/plan-level attribution — `domain.IsSpecAttribution` on a
`needs_input` node question, a graph failure/interrupt reason or failing gate reasons, e.g. the harness's `SPEC failure:`
escalation or `ac_contradictory` — or a human `replan` decision on a task/graph escalation (offered in the escalation
`options` while budget lasts) stops the graph thread, cancels the old plan's open tasks, calls `PlanWork` again with the
failure context appended to `spec.constraints` as `REPLAN CONTEXT: …` (no notes field in `PlanWorkRequest`), re-seals /
re-approves the plan and starts a new graph run; `Options.MaxReplans` (default 1, `< 0` disables) bounds it, then the
existing escalate path applies; an unchanged plan hash fails closed).

## Contracts the other services must satisfy

**AgentGraphService (Python, LangGraph)** — interrupt protocol:
- `GraphRun.status`: `running | interrupted | completed | failed | cancelled`. Node `status`: `pending | lease_requested
  | running | awaiting_verification | needs_input | completed | failed`; `outcome` of a `needs_input` node = question.
- Interrupt (LangGraph `interrupt()`) before starting a task (`lease_requested`), after the harness reports a completion
  claim (`awaiting_verification`, with `evidence_ids`) and when human input is needed (`needs_input`).
- `ResumeGraph.input`: `leases{task: {task_id, fencing_token, expires_at}}`, `denied{task: reason}`,
  `verdicts{task: {verdict: passed|needs_fix|rejected, gate_summary_hash?, failures?, guidance?}}`,
  `answers{task|_graph: {answer, by, inbox_item_id}}`, `revoked{task: reason}`, `command: cancel`.
- A node may only call `HarnessService.StartTask` with the granted `fencing_token`; never mark a node completed before a
  `passed` verdict; on `needs_fix`/`rejected`/`revoked`/`denied` re-request a lease. `RunFeatureGraph` with the same
  work item resumes the existing thread (idempotent).

**IntelligenceService**: `AssessRisk` (tier, max_autonomy; UNSPECIFIED tier is treated as T4), `Clarify`
(`ambiguity_score`, `threshold`, questions with `question_id` + `blocking`), `DraftSpec` (AC ids unique),
`ReplaySpec` (`score` 0..1, `gaps`), `PlanWork` (task ids unique, `depends_on`, `ownership_paths` for developer tasks,
an `output_contract` node and `consensus_required=true` for T3+, `plan_hash`). All idempotent for equal input.

**WorkService (platform)**: `TransitionWorkItem` with `actor_kind=orchestrator` and the reasons used above;
`TransitionTask` accepts `completed` only with actor orchestrator + `gate_summary_hash` matching a passing evaluation,
and **releases the lease** on completed/needs_fix/escalated/cancelled/failed/recovering; `ClaimTask` = same holder
renews with the same token, other holder on a live lease → `granted=false`, expired/no lease → new globally increasing
token; `ValidateFencing` authoritative; `UpsertPlan` may return `{plan_id, task_ids{planned→platform}}`.
**EvidenceService**: `EvaluateGates` with `task_id` (task gates) or empty `task_id` (work-item gates G1, G5/G6),
returns per-gate status, `all_passed`, `summary_hash`; a `waived` gate needs a reason `waiver_approval:<id>`.
`Record` accepts `{kind: spec_replay, ...}`. **InboxService**: `Ask`/`RequestApproval`/`Escalate` return item ids;
the 2-person rule for SE4 is enforced by the platform before it reports `approval_decided`.
**EventService.Append** must be idempotent on `idempotency_key`.

## Deviations / gaps

- Contract gaps (proto not edited): `AskRequest` has no `work_item_id` (work-item questions use `task_id = "wi:<id>"`);
  `RunGraphRequest` has no fencing tokens (delivered via the resume protocol above); no `WorkService.Heartbeat` or
  `ReleaseLease` (renewal = re-claim by the same holder; release = task transition); no `WorkService.ListExpiredLeases`,
  so leases of workflows that were *terminated* (not cancelled) are only expired by the platform's own TTL;
  `WorkItemTransition` has no `plan_approval_id`/`approval_id`/`gate_summary_hash` fields (platform guards that need
  them must look them up); no `AgentGraphService.Cancel` (uses `ResumeGraph{command: cancel}`); no spec persistence RPC
  (spec + replay recorded as evidence).
- Work-item transitions after expiry outside clarifying (e.g. plan approval expired → `cancelled`) may be refused by
  the platform state machine; compensation is best effort and logged.
- Contract-first approval is "the contract node completed with passing gates"; a separate human contract approval
  (aeip's `contract:` inbox approval) is not modelled.
- Budget (aeip `budget.ts`) is not enforced here: budgets travel in `PlannedTask.budget` to the graph/harness; the
  orchestrator only bounds attempts/steps.
- No `ContinueAsNew` yet (bounded by `MaxGraphSteps`).
- Tenant isolation on Signal/Describe uses the workflow memo (`tenant_id`) in addition to the id prefix.

## Integration notes (system integration, 2026-12)

- **Human tier:** `AssessRisk` reads the platform work item (`WorkService.GetWorkItem`, best effort); a tier set by a human
  (`riskDecidedBy=human`) is passed as `human_override`, so the platform record and the workflow agree on the tier.
- **Fresh token for re-runs:** a `lease_requested` node whose outcome is a harness outcome (`OUTCOME_*`: paused by runner
  loss / drain / approval, or escalated then answered) while the task is still leased is first moved to `recovering`
  (reason `revoked`) so the next grant is a NEW, larger token (graph and harness refuse non-increasing tokens).
  Test: `TestPausedHarnessSessionResumesUnderNewToken`.

## Release workflow (deployments)

Durable release of one **deployment run** (a release → one environment). Rules live in the platform
(`platform/src/deployments`, gRPC `msn.platform.v1.ReleaseService`); the workflow orchestrates, drivers run in activities.
Same task queue (`msn-orchestration`), registered in `app.Register`.

```
StartRelease ─▶ ReleaseWorkflow (id rel-<tenant>-<deploymentId>)
  PrepareRelease  (pre-checks: work items passed their gates, promotion order, tier limits; driver config re-validated)
     not ready → TransitionRelease(failed, blockers)            frozen_until → durable timer (≤ FreezeMaxWait) → re-prepare
  RequestReleaseApproval (Inbox, risk summary)  auto_approved → continue
     wait `approval_decided` (inbox_item_id must match) ── timeout → rejected (status expired) ; rejected → rejected
     approved → GetReleaseApproval: decision=approved ∧ DISTINCT human approvers ≥ required (2 for T3+/production) else keep waiting
  approved → deploying: RunDeployment (driver, logs → AppendDeploymentLogs) ── fail → failed → automatic rollback
  verifying: VerifyDeployment (health → smoke → canary window → telemetry) → RecordProductionEvidence per kind
     (smoke | canary | telemetry; not-run kinds are never recorded) ── any failure → failed → automatic rollback
  released → `release_verified` to wi-<tenant>-<workItem> of every included item not done
             (signal failed = no running lifecycle → FinalizeWorkItems)
  rollback routine: StartRollback(trigger automatic|manual) → RunRollback (plan: redeploy_previous | undeploy) + health
                    → FinishRollback(succeeded) → rolled_back | failed ("none" plan ⇒ failed: no rollback plan)
RequestRollback ─▶ running ReleaseWorkflow ⇒ signal `rollback` (handled after the current deploy/verify activity)
                   otherwise RollbackWorkflow (id rb-<tenant>-<deploymentId>) runs the rollback routine (manual)
```

Signals (via `OrchestratorService.Signal`, only for `rel-`/`rb-` ids): `approval_decided` (`approved` bool or
`decision`, `comment`, `inbox_item_id`), `cancel` (`reason`; only before deploying), `rollback` (`reason`). Approvals and
rollbacks from `agent:`/`system:`/… actors are refused by the facade and ignored by the workflow. Query `describe`
→ `ReleaseDescribe` (phase, status, pending signals, version, environment, required approvals, approvers, evidence ids,
rollback id, ignored signals). Result: `released | rejected | expired | cancelled | failed | rolled_back`.
Driver activities (`RunDeployment`, `VerifyDeployment`, `RunRollback`) run with `MaximumAttempts: 1` and heartbeats:
a failed deploy is a result, never re-run blindly. Log sequence numbers start at `(attempt-1)·10⁶` (idempotent on seq).
Facade id policy: `REJECT_DUPLICATE` + `USE_EXISTING` (the platform mints a new deployment id per submission).

**WorkItemLifecycle integration (G5/G6 gap):** at `releasing`, behind version `wil-await-release`, a work item whose
release gates (`G5`/`G6`) do not pass and whose tier requires them (T2+) waits for `release_verified` (internal
signal; `MSN_WI_RELEASE_VERIFY_TIMEOUT`, default 30 days), re-evaluating the gates after each one: non-production
`smoke` can satisfy G5; G6 for T3+ needs the production smoke/canary/telemetry evidence. Timeout → `rolled_back` as before.
T0/T1 are unchanged; recorded histories still replay.

### Drivers (`internal/deploy`, typed code; config JSON validated by the platform schema and again here)

| Driver | Config (camelCase JSON) |
|---|---|
| `local-process` | `command` argv (required, no shell), `workdir`, `env` (no `MSN_` keys), `timeoutSec` (600), `rollbackCommand`, `undeployCommand`, + verification fields. Env passed: `MSN_RELEASE_ID`, `MSN_RELEASE_VERSION`, `MSN_ENVIRONMENT`, `MSN_DEPLOYMENT_ID`, `MSN_ARTIFACTS` (JSON), `MSN_DEPLOY_MODE`, `MSN_ROLLBACK_TO_VERSION`. Exit 0 = success; stdout/stderr streamed as logs. `healthUrl` required. |
| `noop` (recorded) | `outcome` succeed \| fail_deploy \| fail_health \| fail_smoke \| fail_canary \| fail_rollback, `logLines` (3), + verification fields. Never executes or touches the network; calls go to a `Recorder`. |

Verification fields (both): `healthUrl`, `expectStatus` (200), `healthTimeoutSec` (60), `healthIntervalSec` (2),
`smoke` [{`name`, `url`, `expectStatus`, `contains`}] (default: the health URL), `canary` {`windowSec` (30),
`intervalSec` (5), `minSuccessRatio` (0.95), `maxP95Ms` (2000)}. Telemetry = success ratio, error rate, p50/p95/max over
every request made after the target became healthy (warm-up probes reported separately).

### Environment

| Var | Default |
|---|---|
| `MSN_RELEASE_APPROVAL_TIMEOUT` | `48h` |
| `MSN_RELEASE_FREEZE_MAX_WAIT` | `24h` |
| `MSN_RELEASE_VERIFY_TIMEOUT` | `30m` |
| `MSN_RELEASE_DEPLOY_TIMEOUT` | `1h` |
| `MSN_WI_RELEASE_VERIFY_TIMEOUT` | `720h` |

Tests: `internal/deploy` (drivers, verification, local-process via test-binary re-exec + httptest),
`internal/workflows/release_test.go` (happy path, auto approval, rejected, timeout, 2-person rule, agent approval
ignored, deploy failure → auto rollback, smoke/canary/health failure → rollback, no plan, manual rollback signal,
RollbackWorkflow redeploy/undeploy, freeze timer, pre-checks, cancel, FinalizeWorkItems fallback, T3/T2 lifecycle waits),
`internal/server/release_server_test.go`, and `-tags integration` (`release_integration_test.go`: happy path via gRPC with
replay, auto rollback + RollbackWorkflow, local-process driver against an httptest server).

## Tracing (OpenTelemetry, opt-in)

Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set — then `internal/tracing`
installs an SDK TracerProvider with a batch OTLP exporter; when unset nothing is installed (global no-op provider, no
gRPC stats handlers, no Temporal interceptor). Shutdown flushes pending spans (5 s budget).

| Env | Default | Meaning |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset (tracing off) | collector base URL, e.g. `http://localhost:4318` (HTTP) / `http://localhost:4317` (gRPC) |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` | `http/protobuf` or `grpc` |
| `OTEL_EXPORTER_OTLP_HEADERS` | — | e.g. auth headers for a hosted backend (standard OTel env) |
| `OTEL_SERVICE_NAME` / `OTEL_RESOURCE_ATTRIBUTES` | `orchestrator` | resource overrides |
| `OTEL_TRACES_SAMPLER` / `_ARG` | `parentbased_always_on` | standard SDK sampler env |

What is traced: the gRPC `OrchestratorService` server and the outgoing ai / platform clients (`otelgrpc` stats
handlers, health probes filtered), W3C `traceparent` propagation, and Temporal via `go.temporal.io/sdk/contrib/opentelemetry`
(StartWorkflow → workflow → activity spans; the trace context rides in Temporal headers, so an activity's outgoing gRPC
call to the AI service continues the SubmitWorkItem trace). Privacy rule: spans carry ids, methods and status codes
only — no payloads. See `docs/modules/observability.md`.
