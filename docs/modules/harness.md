# Module: Harness (runtime operations)

Console `/harness` (the former "Harness & Models" page at `/ai-ops` now redirects here; Context & Models has its own
module). Operators see how agents execute — live sessions in attested sandboxes, the
**Observe → Reason → Act → Verify → Attribute → Recover** loop step by step, checkpoints, budgets, the tool policies per
risk tier and the points where a human decides — and can pause / resume / cancel / steer a session or request a resume
from a checkpoint. Design references: `docs/architecture/06-harness-reference-architecture.md` (§4 contract, §5 loop,
§6 attribution, §7 entropy, §8 interventions, §9 observability), `03` §3 (tiers, side-effect classes), §5.1 (budgets).

## Layers

| Layer | Where | What |
|---|---|---|
| Contract | `api/proto/msn/harness/v1/harness.proto` (appended) | `service HarnessAdminService { ListSessions, GetSession, ListCheckpoints, ResumeFromCheckpoint, GetRunnerHealth }` + read-model messages |
| Runtime (Go) | `services/execution-plane/harness-runner/internal/service/admin.go`, `internal/state/admin.go` | read models over the session registry, the hash-chained journal, checkpoints, `replay.DecisionTrace`, the live sandbox manager and the hook registry; resume requests |
| Data | `db/postgres/migrations/0020_harness_ops.sql` | `exec.harness_resume_requests` (Go), `exec.harness_budget_requests` (platform); RLS on `app.tenant_id`, FORCE RLS, grants to `aeip_app` |
| BFF (TS) | `services/control-plane/platform/src/harness-ops/`, `src/trpc/harness-ops.router.ts` | REST `/v1/harness/*`, tRPC `harness.*`, StreamEvents bridge, operator actions, budget control, computed policy matrix + approval points |
| Console | `apps/console/app/harness/**`, `components/harness/**`, `lib/harness.ts` | sessions table (live), session detail, runner health, tool policies & approvals, budgets |

## Data model

* **Existing (0009/0015):** `exec.harness_sessions` (registry), `exec.journal` (hash-chained, append-only), `exec.checkpoints`,
  `exec.tool_invocations`, `exec.side_effects`, `exec.budgets` (0002). Nothing is duplicated: every view is derived.
* **`exec.harness_resume_requests`** — `request_id, tenant_id, session_id, task_id, checkpoint_id, requested_by, reason,
  status (pending|honoured|superseded|cancelled), honoured_fencing_token, note, created_at, resolved_at`; at most one
  pending request per session (partial unique index); `CHECK ((status='pending') = (resolved_at IS NULL))`.
* **`exec.harness_budget_requests`** — `request_id, tenant_id, scope_kind (task|agent_run), scope_id, risk_tier,
  current_limits, proposed_limits, tier_default (jsonb), reserve_pct, reason, requested_by, approval_id, inbox_item_id,
  package_hash, status (pending|applied|rejected), decided_note, created_at, resolved_at`; one pending request per scope.

## Runtime RPCs (Go, `HarnessAdminService`, port 50061)

Every request is tenant-scoped (`tenant_id` / `SessionRef.tenant_id`); another tenant's session is `NOT_FOUND`.

| RPC | Result |
|---|---|
| `ListSessions` | filters `states`, `task_id`, `work_item_id`, `agent_role` (`developer` or `AGENT_ROLE_DEVELOPER`), `adapter`; offset page token (50, max 200); live sessions overlay state / turn / usage from the runner |
| `GetSession` | contract summary; current **loop phase** (journal kind → phase, `idle` / `done` from the state); **steps** = one per vendor turn with tool calls (capability, tool id, SE class, status, duration, backend latency, policy decision id / verdict / reason / deciding policies, guard verdict, hook reasons, args + result clipped as data, ledgered side effect, idempotency key); lifecycle events; checkpoints (latest + resumable + why not); **budget** used vs limit for tokens, usd, wall clock, tool calls, steps (turns vs loop cap) and repair loops (limits from the checkpointed budget state incl. approved extensions); **sandbox** (driver, image ref + digest, profile, isolation vs minimum, network, egress allow-list, credential proxy `configured|not_required|missing`, attestation with verification problems; live or from the journal); failure attributions (+ planned recovery, escalation), entropy audits; interventions; resume requests; journal integrity (`state.VerifyChain`) and the replay decision trace |
| `ListCheckpoints` | the session's checkpoints, oldest first, `latest` / `resumable` / `not_resumable_reason` |
| `ResumeFromCheckpoint` | **records a request only** (actor + reason required; only the task's latest checkpoint — an older one would replay side effects; not on terminal sessions). Refused with `SANDBOX_NOT_ATTESTED` when this runner cannot provision an attested sandbox for the session's profile (`sandbox.Manager.CanProvision`). A newer request supersedes a pending one. Honoured by the **normal `Resume` path**: the lease holder's next `Resume` (e.g. the LangGraph node after re-leasing) uses the requested checkpoint and marks it `honoured` with its fencing token; a resume targeting another checkpoint marks it `superseded`. With a strictly higher `fencing_token` the request is honoured immediately through `Resume` |
| `GetRunnerHealth` | runner id/version, draining, capacity (max / active / free slots, backlog), the caller tenant's sessions by state (other tenants only count towards capacity), drivers (isolation, kernel, accepted isolation, health), sandbox profiles (pinned image, attestable or why not), hook registry + manifest digest, adapters, store, uptime |

**Interventions are recorded once.** The console BFF records an operator intervention first and passes the actor as
`user:<id>#<interventionId>`; `loop.SplitActor` makes the harness journal it under that id instead of calling
`InboxService.RecordIntervention` again (steer, cancel). Interventions without the suffix (orchestrator, inbox) are
recorded by the harness as before.

## Platform BFF (REST `/v1/harness`, tRPC `harness.*`)

| REST | tRPC | Roles |
|---|---|---|
| `GET /sessions?states=a,b&taskId&workItemId&agentRole&adapter&cursor&limit` | `sessions.list` | any |
| `GET /sessions/{id}` (+ task lease and `operator` availability) | `sessions.get` | any |
| `GET /sessions/{id}/checkpoints` | `sessions.checkpoints` | any |
| `GET /sessions/{id}/events?after=` (cursor poll) · `GET /sessions/{id}/stream` (SSE, `id` = cursor) | `sessions.events` | any |
| `POST /sessions/{id}:steer` `{message, reasonCode}` | `actions.steer` | lead, admin |
| `POST /sessions/{id}:pause` `{reason, reasonCode}` | `actions.pause` | lead, admin |
| `POST /sessions/{id}:resume` `{reason, reasonCode, checkpointId?}` | `actions.resume` | lead, admin |
| `POST /sessions/{id}:cancel` `{reason, reasonCode}` | `actions.cancel` | lead, admin |
| `POST /sessions/{id}:resume-from-checkpoint` `{checkpointId, reason, reasonCode}` | `actions.resumeFromCheckpoint` | lead, admin |
| `GET /runner` | `runner` | any |
| `GET /policies/matrix` | `policyMatrix` | any |
| `GET /approval-points` | `approvalPoints` | any |
| `GET /budgets` · `GET /budgets/{task\|agent_run}/{id}` | `budgets.list` · `budgets.get` | any |
| `PUT /budgets/{task\|agent_run}/{id}` `{limits, reservePct?, reason}` | `budgets.set` | lead, admin (+ approver above the tier default) |

* **Operator actions:** the session is loaded first (tenant check), state is validated (terminal ⇒ `CONFLICT`), then
  the intervention (`steering` / `takeover` / `cancel`, reason code from the request) is recorded through the existing
  `InterventionLogger` (+ `intervention.recorded`) and a `harness.operator_action` event is appended; only then is the
  harness called. A failed call adds `harness.operator_action_failed`. **Resume** never takes a token from the operator:
  it uses the task's *current live lease* token (`WorkflowService.lease`) and is refused (`STALE_FENCING_TOKEN`) when
  there is no newer live lease — the operator records a resume request instead.
* **Live updates:** `HarnessEventBridge` opens `HarnessService.StreamEvents` per (tenant, session) on demand, buffers
  events with a monotonic cursor, deduplicates the history replay on every reconnect (key `seq|type|at`, so a new runner
  epoch is kept), reconnects after a run ends on the next poll, and closes streams idle for 60 s. The console polls it
  exactly like the task event stream (`tasks.events` with `after`); `/stream` pushes the same events as SSE.
* **Budget control:** views combine the enforced `exec.budgets` record (BudgetManager; enforced by the PDP's
  `BudgetPolicy` on tool calls / agent start), the planned task budget and the **risk-tier default**
  (`harness-ops/tier-defaults.ts`, kept equal to the planner's `msn_ai.decision.profiles.TIER_PROFILES` by a test).
  `set`: missing ancestors (tenant → project → work item → task) are created unlimited; lowering or staying within the
  default applies at once (`BudgetManager.setLimits` → `budget.limits_changed` + `harness.budget_changed`); any
  dimension above the default creates an Inbox approval (`harness.budget.raise`, SE2, approver ≠ requester) and a
  pending request (`harness.budget_change_requested`). An `approval.decided` hook (and every read) reconciles: approved ⇒
  limits applied; rejected / expired ⇒ request closed (`harness.budget_change_rejected`). Every change is a
  `policy_override` intervention.
* **Tool policies per tier** are *computed*, not written down: the tenant's bundle (`buildBundle` with its typed
  settings) is instantiated and the real policy classes are run per tier at the tier's maximum autonomy for each
  side-effect class, declared effect, git operation and platform rule (allow / ask / deny / abstain), plus the redaction
  transform, egress allow-list, limits and role capabilities. **Approval points** derive from the tier profiles
  (spec, plan / release from T2, reviewers), the side-effect matrix (ask ⇒ human, SE4 ⇒ two people), ask-rows and the
  budget rules.

## Console

* `/harness` — runner health cards (capacity, drivers, sandbox profiles, hooks) and the sessions table (live, filters
  active / paused+escalated / ended / all, role, adapter, pagination).
* `/harness/sessions/{id}` — state + loop phase rail, operator controls (in-page confirm dialog with reason and
  intervention reason; buttons disabled with the reason when the role or the state does not allow them), resume
  requests, live event feed (bridged StreamEvents; structural events refresh the read model), loop timeline (turns →
  tool calls → policy decision / guard / hooks / args / result, loop events per turn), budget meters, checkpoints with
  "Resume from here…", sandbox + attestation + egress + credential proxy, failure attribution, entropy, journal
  interventions, replay decision trace, task contract.
* `/harness/policies` — tool policy matrix per tier and approval points.
* `/harness/budgets` — open a task / agent-run scope, see enforced / spent / planned / tier default, change limits
  (preview says whether it needs an approver), pending requests and history.

Untrusted content (tool arguments, results, agent text) is only ever rendered as text.

## Tests

* Go: `internal/service/admin_test.go` (listing + tenant scoping + filters + paging, timeline, denied call, resume request
  honoured through `Resume`, refusal without an attestable sandbox, runner health over gRPC, phase mapping,
  pre-recorded interventions not recorded twice), `internal/state/admin_test.go` (Mem store suite);
  `-tags integration`: `internal/state/admin_pg_integration_test.go` (Pg suite + RLS), `internal/service/admin_pg_integration_test.go`.
* Platform: `test/harness-ops.test.ts` (tier parity with the planner, policy matrix + approval points, budget flow with
  the Inbox, operator actions + interventions + events, bridge, tRPC RBAC, gRPC client against an in-process server),
  `test/harness-ops.int.test.ts` (Nest app + Postgres: REST RBAC, cross-tenant 404, intervention rows, events, budget
  approval end to end, RLS on `exec.harness_budget_requests`).
* Console: `test/harness.test.ts` (nav, RBAC hints, action availability, phases, meters, live merge, budget preview).

## Known gaps

* Budget **spend** in `exec.budgets` is only as current as its writers (the harness tracks session usage in its own
  checkpointed budget, shown in the meters; nothing records harness spend into `exec.budgets` yet).
* The live feed only covers the current run on the runner that holds the session (the bus is in-process); the journal
  timeline is the durable record.
* With several harness-runners the platform talks to one address (`MSN_HARNESS_ADDR`); a session adopted from a dead
  runner is served from the journal (sandbox `source: journal`).
