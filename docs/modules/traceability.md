# Module: End-to-end traceability

Console route `/traceability/{workItemId|projectId}` (linked from the work item page and the backlog PRD page).
One chain per project, epic, feature or story:

```
Project → Requirements (BR / FR / NFR, acceptance criteria) → User stories
User story → Architecture / Design (architect, designer, database artifacts)
Tasks → Agent runs → Source code (commits, merged PR)
Source code → Test cases → Test results (bound to acceptance criteria)
Release → Monitoring (signals, incidents) → Feedback (bug / incident work items)
```

The chain lives in the **Knowledge Graph** (Postgres schema `kg`, migrations 0008 / 0024 / 0043). Two writers fill it:

1. the harness **execution recorder** (AI service, unchanged): task → agent run → evidence / code change / failure,
   task ─implements│tests→ AC requirement, verifier verdicts (`satisfied`);
2. the platform **traceability projector** (this module): everything the platform owns — projects, the backlog
   hierarchy, typed requirements, design artifacts, test results, merged PRs, releases, incidents and feedback items.

## Layers

| Layer | Where | What |
|---|---|---|
| DB | `db/postgres/migrations/0043_traceability.sql` | KG evidence kinds `project`, `design`; `work.spec_requirements`; `work.trace_projection_cursors` |
| Platform (TS) | `services/control-plane/platform/src/traceability/` | `projection.ts` (event → KG batch, pure), `store.ts` (facts under RLS, requirements, cursor), `traceability.service.ts` (projector + chain query), `knowledge.client.ts`, REST controller, Nest module |
| Platform tRPC | `src/trpc/traceability.router.ts` | `traceability.get`, `traceability.requirements`, `traceability.sync` |
| AI (Python) | `services/intelligence/ai/src/msn_ai/knowledge/traceability.py` | `apply_projection` (RecordExecution `mode: "projection"`), `end_to_end` chain query with gaps |
| Contract | `api/proto/msn/ai/v1/ai.proto` (no change) | `KnowledgeService.RecordExecution(Struct)` and `KnowledgeService.Traceability(TraceRequest)` with `node_kind` `project` \| `work_item` |
| Console | `apps/console/app/traceability/[id]/page.tsx`, `lib/traceability.ts` | tree of items, per item the chain (requirements, design, tasks · runs · code · tests, releases · incidents · feedback), coverage, gap badges |

## Typed requirements (`work.spec_requirements`)

The orchestrator keeps the spec (with its typed `requirements`, proto `msn.ai.v1.Requirement`) in workflow state; it
reaches the platform only inside the **spec approval package** (`spec:<workItemId>` approvals, `package.details`).
The projector persists them from `approval.requested` (status `proposed`) and `approval.decided` (`approved` /
`rejected`); an approved version marks the approved rows of earlier versions `superseded`. A replayed `requested`
never downgrades a decision. Kinds are normalised to `business | functional | non_functional` (`BR`, `FR`, `NFR`
accepted); rows without id, text or a known kind are dropped.

Tiers that need no human spec approval produce no `spec:` approval, so their typed requirements are not persisted
(their acceptance criteria still reach the graph through the harness task contracts).

API: `GET /v1/work-items/{id}/requirements[?allVersions=true]`, tRPC `traceability.requirements` (viewer+).

## Projector

A platform loop (`MSN_TRACEABILITY_INTERVAL_MS`, default 5 s, `0` = off; disabled in tests and without a knowledge
address) reads each tenant's hash-chained event log after its cursor (`events.event_log.seq`), projects the events
below and sends one batch per event to `KnowledgeService.RecordExecution` (`MSN_KNOWLEDGE_ADDR`, default
`MSN_INTELLIGENCE_AI_ADDR`; deadline `MSN_TRACEABILITY_DEADLINE_MS`). `POST /v1/traceability/sync` (lead/admin) runs
the caller's tenant now.

* **State-pull, idempotent**: an event is a trigger; the *current* platform record is projected, every node is an
  identity upsert and `retain` expires edges that no longer hold (changed parent, removed dependency / release item),
  so replays and reorders converge. The cursor (seq + event id) advances only past applied events.
* **Failures**: a transport / database error stops the tenant's run before that event (retried next tick); a batch the
  graph rejects (`BAD_INPUT` …) is skipped and recorded in `trace_projection_cursors.last_error` so one record never
  blocks the stream. Without a knowledge service the requirements are still persisted.
* **First start** replays the whole event log (backfill).

| Event | Projected |
|---|---|
| `project.created`, `project.repository_connected` | `project` node |
| `work_item.created \| state_changed \| backlog_updated \| dependencies_changed \| risk_raised \| rework_requested`, `risk.assessed` | `work_item` (level, status, tier, priority) · parent/project `CONTAINS` · `DEPENDS_ON` |
| `approval.requested \| decided \| expired` (`spec:`) | `spec ─DERIVED_FROM→ story`, typed + AC `requirement` nodes, `AC ─SATISFIES→ FR/NFR`, anchors `story ─implements→ requirement`; rows in `work.spec_requirements` |
| `spec.approved` (platform SpecService) | spec + AC requirements (approved) |
| `task.state_changed`, `task.leased` | `task` (role, status) · `story ─SPAWNS→ task` |
| `evidence.created` (`harness_completion` with a design schema) | `design` (`design-note@1` architect, `ui-spec@1` designer, `data-model@1` database) · `task ─YIELDS→ design ─DERIVED_FROM→ story` |
| `evidence.created` (test methods) | `test_run` (passed / failed / skipped / not_run) · `task ─YIELDS→ test_run` |
| `evidence.bound` (acceptance criterion, test evidence) | anchor `test_run ─tests→ AC requirement` |
| `work_item.result_merged` | `code_change` (merged, PR url / number) · `story ─YIELDS→ code_change` |
| `release.*`, `deployment.succeeded \| failed \| cancelled`, `rollback.completed \| failed` | `release` (`<project>@<version>`) · `story ─SHIPPED_IN→ release` · anchor `release ─deploys→ environment` |
| `incident.opened \| updated \| resolved \| bug_created` | `incident` · `incident ─AFFECTS→ release` · anchor `incident ─affects→ environment` · `bug ─DERIVED_FROM→ incident` |

## Vocabulary changes (`msn_ai/knowledge/vocabulary.py`, closed sets)

* Node kinds `project` and `design` (evidence graph, stateless). DB check constraint replaced in 0043.
* `DUAL_GRAPH_RELS = {CONTAINS, DEPENDS_ON, AFFECTS}` may also link two **evidence** nodes (never across graphs —
  anchors stay the only cross-graph link). Domain/range: `CONTAINS` adds `project`, `work_item`; `AFFECTS` adds
  `incident`. Agents still may not assert `CONTAINS` (`agent_observation` source); projections use `derived`.
* A projection may create evidence nodes plus `requirement` and `environment` engineering nodes only. States follow
  `KIND_STATES`; an illegal transition (e.g. `done → open` on a reworked item) keeps the node state and is counted
  as `stale_states` — the raw platform status is always in `props.status`.

## Chain query and gaps

`GET /v1/traceability/{id}` (viewer+), tRPC `traceability.get`. `id` is a project or a work item of any level; the
platform resolves which, calls `KnowledgeService.Traceability(node_kind, "<kind>:<id>")` and adds platform facts
(persisted typed requirements, monitoring signals per release, projection freshness). Degraded answers carry
`degraded: not_projected | knowledge_unavailable` with the platform facts instead of failing.

Response: `root`, `projectId`, `items[]` (epic → feature → story, with `parentId`, `dependsOn`, `requirements[]`
with tests / implementing tasks, `specs`, `designs`, `tasks[]` with agent runs, commits and test runs, merged
`codeChanges`, `releases[]` with incidents and their feedback items, `gaps[]`), flattened `gaps`, `summary`
(counts, `requirementCoverage`, `gapsBySeverity`), `requirements` (persisted), `projection`.

| Gap | Severity | Rule |
|---|---|---|
| `requirement_without_test` | warning | AC without a passing test / completed tester task and not `satisfied`; typed requirement none of whose ACs is tested |
| `requirement_without_acceptance` | info | FR / NFR not covered by any acceptance criterion |
| `story_without_requirements` | warning | story with neither typed requirements nor ACs |
| `story_without_design` | warning | T2+ story without a design artifact |
| `story_without_tasks` | warning | story in progress / verifying / releasing / done without recorded tasks |
| `task_without_code_change` | warning | completed developer task without a commit |
| `failing_test` | error | a test result of the story failed |
| `done_without_release` | info | done story not shipped in any release |
| `release_without_monitoring_signal` | warning | deployed release with no monitoring signal and no incident (platform-side) |
| `incident_without_feedback` | warning | unresolved incident without a follow-up work item |
| `container_without_children` | info | epic / feature without children |

## Tests

* Python `tests/knowledge/test_traceability_e2e.py` (memory + Postgres KG): hierarchy and gaps, full chain
  requirement → feedback with the execution recorder, idempotency / tolerant states / `retain`, gRPC dispatch.
* Platform `test/traceability.test.ts` (projection per event family, requirements parsing, projector cursor / failure
  handling, chain enrichment, degraded answers) and `test/traceability.int.test.ts` (real Postgres: event log →
  projector → batches, requirements REST / tRPC, tenant isolation, RBAC).

## Not covered yet

* Requirement links from design artifacts (`acceptance_refs` of `ui-spec@1` screens / `data-model@1` entities are
  kept as props, not anchored: the evidence does not carry the spec id).
* Typed requirements of tiers without human spec approval (no package reaches the platform).
* Monitoring signals are counted at query time, not projected as nodes.
