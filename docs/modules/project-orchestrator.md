# Project orchestrator ("Human as Requester")

A non-technical requester describes a whole product in natural language and can attach documents. For example: "Tôi muốn xây dựng một hệ thống CRM quản lý khách hàng, nhân viên kinh doanh, cơ hội bán hàng và báo cáo doanh thu". The **ProjectLifecycle** Temporal workflow, the project-level Master Orchestrator, then runs the whole SDLC. It asks the requester only the decisions that [autonomy.md](autonomy.md) classes as `business_critical`.

## Components

| Part | Where |
|---|---|
| Run API, step protocol, delivery package | platform `src/project-runs/*` (`ProjectRunService`, `AutonomyService`, controller, tRPC `projectRuns.*`, gRPC `msn.platform.v1.ProjectRunService`) |
| Storage | `work.project_runs`, `work.autonomy_decisions`, `core.projects.autonomy_mode` (migration 0045) |
| Workflow | orchestrator `internal/workflows/project.go`, `internal/model/project.go`, activity `ProjectStep` (`internal/activities/project.go`) |
| Start RPC | `OrchestratorService.StartProject` → workflow id `prj-<tenant>-<run>` (idempotent per run) |
| Console | `/request` (entry page), `/projects/{id}/run` (run page) |

The platform stays the source of truth. The workflow never edits work items itself. Every durable effect is a `ProjectRunService.Step` call, and every step is idempotent: proposals are reused, decisions are keyed, run patches converge. The step list is documented in `api/proto/msn/platform/v1/project.proto`.

When a run starts, the platform creates the epic with the request and documents. It also points the epic's orchestration row at the project workflow. As a result, the requester's answers and decisions on the epic's Inbox items reach ProjectLifecycle through the usual `LifecycleService.decide` path.

## Phases

1. **intake**: the run and the epic exist, and the workflow has started.
2. **discovery**: a discovery brief of the request (best effort).
3. **clarifying**: at most `max_clarify_rounds` rounds (default 3).
   - Only blocking questions are asked, at most `max_questions` per round (default 5).
   - Non-blocking questions are settled with the recommended option and listed as assumptions in the PRD confirmation.
   - In requester mode, technical questions are answered by policy and business questions wait for the requester.
   - If an answer times out, the recommended option is assumed and the decision is logged.
4. **prd**, then **awaiting_prd_confirmation**: the PRD is drafted (`PRD-<epic>`) and summarised on the run.
   - The requester confirms it once, through the `project.prd:<epic>` approval (business_critical/requirements, always human).
   - Changes requested with a comment produce a revised draft, up to `max_prd_revisions` (default 2).
   - A rejection without a comment stops the run.
5. **decomposing**: the Product Agent decomposes the epic into features and then into stories.
   - Requester mode: the backlog is accepted by policy (`project.backlog_accept`, reversible).
   - Supervised mode: the human accepts each level through `project.backlog_accept:<epic>:<level>`.
   - Won't-have items are never created.
6. **estimating**: a rule estimate per story (Fibonacci points; hours = points × 4). It is stored on the run.
7. **delivering**: a scheduler loop polls every `poll_interval`, default 1 min.
   - Stories are submitted through the platform intake (`submitOrHold`), so each story runs its own WorkItemLifecycle.
   - Order is by priority (must → should → could) and only once the story's dependencies are delivered. `includeShould=false` drops should and could stories.
   - No more than `wipLimit` stories are in flight (default 3).
   - Story outcomes:
     - A lifecycle that ended unsuccessfully (changes requested, failed, rolled back) gets an automatic **rework** with feedback, up to `maxReworkPerStory` (default 2). The rework is logged as `bounded_automatic_rework`.
     - After that, or for a cancelled or rejected story, the requester gets an **escalation** with skip, retry or stop.
     - A dependency dead end gets an escalation to re-plan without the blocked stories, or to stop.
   - A story counts as delivered at `done` or `releasing`, because T2+ stories wait for the project release.
8. **acceptance**: a rule over the backlog. Every must story is delivered and every feature with must or should stories is covered. If the rule fails, the requester decides whether to accept anyway (`project.acceptance`) or stop.
9. **releasing**: one release of the delivered stories to the project's production environment, or the last environment if there is no production one.
   - The production deployment approval in the deployments module is the requester's decision (business_critical/production_release).
   - With no environments, the release is skipped and noted.
   - The workflow polls the release status until a terminal status or `release_timeout`.
10. **monitoring**: the hookup is recorded on the run. The monitoring module watches the project environments, and incidents reach the Inbox.
11. **delivered**: the delivery package (`work.project_runs.delivery`) is written, and the run finishes with `project.delivered`, `project.delivery_ready` and `project.run_finished`.

The package contains:
- summary, request and PRD
- estimates, stories and their status
- traceability (epic → features → stories)
- acceptance result and release
- decision counts
- usage in tokens and USD
- links to the backlog, the run, deployments and monitoring

## Stop conditions

| Condition | Effect |
|---|---|
| Requester cancel (`POST /v1/projects/{id}/run:cancel`) | the `cancel` signal is sent and the run is `cancelled` |
| USD or token budget (`maxUsd`, `maxTokens`, from `exec.budgets` of the stories) | `project.budget:<epic>:<n>` approval (financial). Approve extends the limit by 50% or to the values sent (`maxUsd`, `maxTokens`, `deadlineHours`); reject or timeout gives `stopped` |
| Wall-clock deadline (`deadlineHours` → `deadlineAt`) | same approval |
| Scheduler rounds (`maxRounds`, default 2000) | same approval |
| PRD, backlog or acceptance not confirmed in time, or rejected | `stopped` |
| Requester chooses "stop" on an escalation | `stopped` |

## API

```
POST /v1/projects/{id}:run           {request, title?, mode: supervised|requester, attachments?, budget?: {maxUsd, maxTokens, deadlineHours, maxRounds, maxReworkPerStory, wipLimit, includeShould}}
GET  /v1/projects/{id}/run[?runId=]  run, timeline, stories + board, waitingForYou, decisions, delivery
GET  /v1/projects/{id}/runs          history
POST /v1/projects/{id}/run:cancel    {reason?}
GET|PUT /v1/projects/{id}/autonomy   GET {mode, by, at}; PUT {mode} (lead/admin)
GET  /v1/projects/{id}/autonomy/decisions[?runId=&limit=]
GET  /v1/autonomy/policy
```

Every endpoint has a tRPC equivalent under `projectRuns.*`. A project has at most one active run, enforced by a unique index; a second run gets 409.

## Determinism

ProjectLifecycle is new, so it carries no version markers yet. Its replay fixture `internal/workflows/testdata/project_requester.history.pb` was recorded by `internal/integration/project_integration_test.go` (`MSN_WRITE_REPLAY_HISTORY=1`), and `TestWorkflowDeterminismReplay` replays it. Any later change to the order of commands must be guarded with `workflow.GetVersion`. WorkItemLifecycle is unchanged. The `ReplaySpec` activity now sends `work_item_id`. That is an activity-only change: `ReplayIn.work_item_id` is optional, and when it is absent it is derived from `SPEC-<work item>`.

## Configuration (orchestrator)

`MSN_PROJECT_POLL_INTERVAL` (1m), `MSN_PROJECT_ANSWER_TIMEOUT` (72h), `MSN_PROJECT_APPROVAL_TIMEOUT` (7d), `MSN_PROJECT_RELEASE_TIMEOUT` (7d).
