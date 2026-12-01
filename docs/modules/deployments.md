# Module: Deployments (release management)

Environments per project with an ordered **promotion path**, **releases** (a version = a set of work items + artifact
digests), **deployments** (one run of a release on one environment, with logs and a recorded **rollback plan**) and
**rollback records**. Every run is a durable Temporal workflow (`ReleaseWorkflow`) that does pre-checks, asks humans for
approval through the Inbox, deploys through a typed **driver**, verifies the deployment and records **production evidence**
bound to the work items, and rolls back automatically on failure. Cloud/Kubernetes/Terraform targets are out of scope for
now: the driver interface is pluggable and ships `local-process` and a recorded `noop` driver.

| Layer | Where | Language |
|---|---|---|
| Data | `db/postgres/migrations/0019_deployments.sql` (schema `deploy`) | SQL (RLS, forced) |
| Contract | `api/proto/msn/platform/v1/platform.proto` → `ReleaseService`; `api/proto/msn/orchestrator/v1/orchestrator.proto` → `StartRelease`, `RequestRollback` | proto |
| Durable workflow + drivers | `services/control-plane/orchestrator/internal/{workflows/release.go, activities/release.go, deploy/*, model/release.go}` | Go / Temporal |
| Platform API + rules | `services/control-plane/platform/src/deployments/*` · REST `/v1/environments`, `/v1/releases`, `/v1/deployments`, `/v1/deploy/*` · tRPC `deployments.*` (`src/trpc/deployments.router.ts`) · gRPC `msn.platform.v1.ReleaseService` | TypeScript / NestJS |
| Console | `apps/console/app/deployments/**`, `components/deployments/*`, `lib/deployments.ts` | Next.js |

## Data model (`deploy.*`)

| Table | Content |
|---|---|
| `target_schemas` | global reference data: one JSON Schema per typed driver (`local-process`, `noop`). Behaviour stays in Go code; the schema only validates an environment's target configuration (no YAML). |
| `environments` | per project: `name`, `kind` (development/staging/production/custom; at most one production), `position` (promotion order), `protection` `{requiredApprovers 0–2, maxTier, freezeWindows[]}`, `driver`, `target_config` (validated against the schema), current release/deployment, health (`unknown/healthy/degraded/down` + detail + checked at), optimistic `revision`, `archived_at`. |
| `releases` | `version` (unique per project), title, notes, `artifacts [{name, digest sha256:…}]`, `max_tier`, `status`, target environment + current deployment (the current run), `status_reason`. |
| `release_items` | work items of a release (snapshot of title + tier) with their state in this release: `included → releasing → released | rolled_back`. |
| `deployments` | one run: `kind` deploy/rollback, `status` (`pending, awaiting_approval, running, verifying, succeeded, failed, rolled_back, cancelled`), driver, version, previous release, **rollback plan**, Inbox approval + required approvals, Temporal workflow ref, verification summary (per kind: passed + evidence id), timestamps. At most one active deploy run per environment (partial unique index). |
| `deployment_logs` | append-only (`aeip_app` has no UPDATE/DELETE): `(deployment_id, seq)` idempotent, stream stdout/stderr/system, sanitised text. |
| `rollbacks` | one per rolled-back run: trigger automatic/manual, reason, the plan used, the rollback run, status, error. |

Production evidence itself is regular **evidence** (`evidence.*`): content-addressed, versioned per lineage, bound to the work
items (and their platform-spec ACs) and to the release (`target_kind = release`).

## Release status machine

```
draft ─submit─▶ pending_approval ─▶ approved ─▶ deploying ─▶ verifying ─▶ released
   │                 │  │                 │          │             │          │ (promote to the next stage → pending_approval)
   └▶ cancelled      │  └▶ rejected ──────┘          └──▶ failed ◀─┘          └▶ rolled_back (manual rollback)
                     └▶ cancelled / failed (pre-checks)   failed ─▶ rolled_back (automatic rollback succeeded)
rejected | failed | rolled_back ─resubmit─▶ pending_approval
```
`rolled_back` is only set by `FinishRollback(succeeded)`; a failed rollback leaves the release `failed` and the environment `down`.

## Flow (one run)

1. **Submit** (`POST /v1/releases/{id}:submit {environmentId}`, member+): the platform runs the **pre-checks** synchronously
   and refuses with every blocker (`RELEASE_NOT_READY`): each included work item must be `releasing` or `done` and every task
   of its plan `completed` with every tier task gate passed (waived only with an approval id) — `not_run`/missing is never a
   pass; the release tier must be ≤ the environment's `maxTier`; **promotion order**: the previous stage (greatest position
   below the target) must currently run this release. It creates the deployment (rollback plan + required approvals) and
   starts `ReleaseWorkflow` (`rel-<tenant>-<deploymentId>`).
2. **Workflow pre-checks** (`PrepareRelease`) again; inside a **freeze window** the workflow waits on a durable timer.
3. **Approval** (`RequestReleaseApproval`): Inbox approval `deploy:<releaseId>:<env>` with a **risk summary** (tiers, items,
   blast radius, previous version, rollback strategy, artifacts, freeze, notes). Required approvers: production or any T3+
   item ⇒ **2 distinct humans** (2-person rule, SE4); staging/custom with T2+ ⇒ 1; else 0 (approved by rule, event
   `release.auto_approved`); the environment's `requiredApprovers` is a floor. The submitter can never approve (Inbox SoD).
   Decisions are made in the Inbox or on the release page; the platform's `LifecycleService` approval listener routes the
   final decision to the workflow as `approval_decided`. The workflow re-checks `GetReleaseApproval` (decision + distinct approvers).
4. **Deploy** through the driver (`RunDeployment`, logs streamed to `AppendDeploymentLogs`).
5. **Verify**: health → smoke checks → canary window → telemetry statistics; each kind is recorded with
   `RecordProductionEvidence` and bound to every work item:

   | kind | production environment | other environments |
   |---|---|---|
   | smoke | `production_smoke` (P4, proof → G6) **and** `smoke` (proof → G5) | `smoke` (proof → G5) |
   | canary | `canary` (P4, proof → G6) | `preprod_canary` (supporting only) |
   | telemetry | `telemetry` (P4, proof → G6) | `preprod_telemetry` (supporting only) |

   When verification starts the platform also records `rollback_readiness` (passed iff the plan is executable; G5 for T3+).
   Lineage = (work item, operation, method, environment) so a newer run supersedes an older one; `examined = 0` never counts
   as a pass.
6. **Released**: environment current release + health; release items `released`; the workflow signals `release_verified` to
   each work item's `WorkItemLifecycle`, which re-evaluates G5/G6 and moves `releasing → done` (fallback when no lifecycle
   workflow runs: `FinalizeWorkItems`).
7. **Failure** (deploy or any verification kind): `failed` → **automatic rollback** (`StartRollback` → driver rollback with the
   recorded plan → `FinishRollback`). **Manual rollback**: `POST /v1/releases/{id}:rollback` (approver/lead/admin) →
   `OrchestratorService.RequestRollback` (signal `rollback` to a running workflow, else `RollbackWorkflow`).

### G6 gap closed
`WorkItemLifecycle` used to evaluate G5/G6 immediately at `releasing`; T3+ work items could never reach `done` because nothing
recorded production evidence. Now (workflow version `wil-await-release`) a T2+ item whose release gates do not pass waits in
`releasing` for `release_verified` signals and re-evaluates after each one (timeout `MSN_WI_RELEASE_VERIFY_TIMEOUT`, then the
existing `rolled_back` path). The platform gate `G5` approval `release` also accepts the orchestrator's `release:<workItemId>` approval.

### Rollback plan
Computed when the run is prepared (until it is approved): `redeploy_previous` (the environment's current release: version,
artifacts, previous deployment) · `undeploy` (first release, when the target can undeploy: `noop`, or `local-process` with
`undeployCommand`) · `none` (manual recovery; the approval package says so and `rollback_readiness` fails).

## Drivers (Go, `internal/deploy`)

- `local-process`: runs `command` (argv, **no shell**) on the orchestrator worker with `MSN_RELEASE_ID`, `MSN_RELEASE_VERSION`,
  `MSN_ENVIRONMENT`, `MSN_DEPLOYMENT_ID`, `MSN_ARTIFACTS` (JSON), `MSN_DEPLOY_MODE`, `MSN_ROLLBACK_TO_VERSION`; exit 0 = success;
  then health-checks `healthUrl`; `smoke[]`, `canary{windowSec, intervalSec, minSuccessRatio, maxP95Ms}`, `rollbackCommand`,
  `undeployCommand`, `timeoutSec`, `workdir`, `env`.
- `noop` (recorded): simulates `outcome` = succeed | fail_deploy | fail_health | fail_smoke | fail_canary | fail_rollback; records
  every call (tests, dry runs).
Example `local-process` config:
```json
{ "command": ["node", "scripts/deploy.mjs"], "healthUrl": "http://localhost:3000/healthz",
  "smoke": [{ "name": "home", "url": "http://localhost:3000/", "expectStatus": 200 }],
  "canary": { "windowSec": 60, "intervalSec": 5, "minSuccessRatio": 0.95, "maxP95Ms": 1000 },
  "undeployCommand": ["node", "scripts/stop.mjs"] }
```

## APIs

REST (`/v1`, problem+json):

| Method | Path | Roles |
|---|---|---|
| GET | `/v1/environments?projectId=`, `/v1/environments/{id}` | any |
| POST / PUT | `/v1/environments`, `/v1/environments/{id}` (`expectedRevision`) | lead/admin |
| POST | `/v1/environments/{id}:archive` | lead/admin |
| GET | `/v1/releases?projectId=&status=&cursor=&limit=`, `/v1/releases/{id}` (detail: items + G5/G6, runs, approvals, rollbacks, evidence) | any |
| POST / PUT | `/v1/releases` (from releasable work items), `/v1/releases/{id}` (draft only) | member+ |
| POST | `/v1/releases/{id}:submit {environmentId}`, `:cancel {reason?}` | member+ |
| POST | `/v1/releases/{id}:approve {decision: approve|reject, rationale}`, `:rollback {environmentId?, reason}` | approver/lead/admin |
| GET | `/v1/deployments?projectId=&releaseId=&environmentId=`, `/v1/deployments/{id}`, `/v1/deployments/{id}/logs?after=&limit=` | any |
| GET | `/v1/deploy/board?projectId=`, `/v1/deploy/candidates?projectId=`, `/v1/deploy/target-schemas` | any |

tRPC `deployments.*`: `targetSchemas`, `board`, `candidates`, `environments.{list,get,create,update,archive}`,
`releases.{list,get,create,update,submit,cancel,decide,rollback}`, `deployments.{list,get,logs}` — same RBAC.

gRPC `msn.platform.v1.ReleaseService` (Go activities): `PrepareRelease`, `TransitionRelease` (idempotent; enforces the
machine; `rolled_back` only via `FinishRollback`), `RequestReleaseApproval` (idempotent per run), `GetReleaseApproval`,
`AppendDeploymentLogs` (idempotent on seq; platform lines use seq ≥ 9·10⁹), `RecordProductionEvidence`, `StartRollback`
(idempotent per run), `FinishRollback`, `FinalizeWorkItems`. `OrchestratorService.StartRelease` / `RequestRollback`; release
signals via `Signal`: `approval_decided`, `cancel`, `rollback`.

## Events (hash-chained, outbox → NATS)
`environment.created|updated|archived`, `release.created|updated|submitted|status_changed|approval_requested|auto_approved|cancel_requested`,
`deployment.started|succeeded|failed|cancelled|evidence_recorded`, `rollback.requested|started|completed|failed`, plus the
Inbox (`approval.*`) and evidence (`evidence.*`) events.

## Security
Tenant isolation: RLS forced on every `deploy.*` table; tenancy from the authenticated caller (REST/tRPC) or the request
`tenant_id` (internal gRPC); cross-tenant tests in `test/deployments.int.test.ts`. RBAC per route (above). Logs are untrusted
data (control characters stripped, rendered as text). Commands are argv lists configured by leads/admins and validated by schema.

## Console (`/deployments`)
Environment board (what version runs where, health + when it was checked, run in flight, last run, protection, freeze),
release list with filters and paging, deployment history; release detail (summary, work items with lifecycle + G5/G6,
production evidence vs readiness evidence, timeline, runs, live logs, approvals with decisions and risk summary, rollbacks);
create-release flow (releasable work items, artifacts, notes); submit to a promotion-path environment; approve/reject (links
to the Inbox); rollback button opening an in-page `<dialog>` with the recorded plan and a reason; environments page (create /
edit protection, driver and JSON config with the schema shown / archive). Live parts poll only while a run is in flight.

## Tests
- Platform: `test/deployments.test.ts` (rules, freeze windows, promotion, readiness, rollback plan, evidence mapping, JSON
  Schema subset), `test/deployments.int.test.ts` (REST/tRPC/gRPC end to end on Postgres: 2-person rule, G6 blocked then passing
  with production evidence → done, automatic + manual rollback, rejection, RLS + cross-tenant).
- Orchestrator: `internal/workflows/release_test.go` (happy path, rejected, expired, deploy failed → auto rollback,
  verification failed → rollback, manual rollback, 2-person rule, freeze, cancel, lifecycle `release_verified`),
  `internal/deploy/deploy_test.go`, `internal/server/release_server_test.go`, `-tags integration` against compose Temporal.
- Console: `test/deployments.test.ts`.

## Not done / next
Cloud targets (Kubernetes, Terraform, cloud CLIs) are deliberately not built (later phase); add them as new typed drivers +
a schema row. Health is the outcome of the last verification/rollback (no periodic prober yet). Freeze windows are UTC.
