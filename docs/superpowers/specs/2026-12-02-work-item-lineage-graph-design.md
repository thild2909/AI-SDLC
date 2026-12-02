# Work item lineage graph

Date: 2026-12-02 · Status: approved

## Goal
An interactive graph of one work item's delivery lineage (work item → acceptance criteria → plan nodes/tasks →
evidence → approvals → releases), in the style of an agent "exploration graph": pan/zoom, minimap, legend that
toggles node kinds, and a side panel with quick actions. Read + quick actions only; no editing of graph structure.

## Placement
- New full-bleed route `/work/[id]/graph` (stories only; other levels redirect to the backlog page like `/work/[id]`).
- `/work/[id]` keeps its static plan DAG as a preview and gets an **Open graph** link.

## Data (no backend change)
Composed client-side from existing tRPC queries: `workItems.get`, `specs.version`, `plans.get`,
`workItems.traceability`. Polled every 5 s while the work item is not terminal.

Pure builder `lib/lineage-graph.ts` → `{ nodes, edges }`, laid out with the existing `layoutDag` (lib/dag.ts).

| Node kind | Id | Source |
|---|---|---|
| `work` | `work` | workItems.get |
| `ac` | `ac:<acId>` | spec acceptanceCriteria + any acId found in traceability rows |
| `task` | `task:<nodeId>` | plan descriptor nodes + `nodeStatus`; tasks whose node is not in the plan are added |
| `evidence` | `ev:<id>` | traceability `evidenceIds` |
| `approval` | `appr:<id>` | traceability `approvals` |
| `release` | `rel:<id>` | traceability `releases` |

| Edge kind | From → To | Rule |
|---|---|---|
| `specifies` | work → ac | every AC |
| `implements` | ac → task | plan node `acceptanceRefs` |
| `depends` | task → task | plan `dependsOn` + descriptor edges |
| `plans` | work → task | task with no incoming edge (keeps everything rooted) |
| `produced` | task → evidence | task and evidence in the same traceability row; AC → evidence when the row has no task |
| `approves` | task → approval | same row (AC → approval when no task) |
| `ships` | task → release | same row (AC → release when no task) |

Edges always point "forward" (work → … → release) so the layout stays acyclic; the evidence→AC "proves" relation is
shown in the detail panel, not as an edge. AC rows with `unexamined: true` are flagged. Commits and test names are
shown in the AC / evidence detail panel rather than as nodes.

## UI
- React Flow (`@xyflow/react`), loaded only on this route. Custom node card: kind icon + colour, title, status dot.
- Legend: one chip per node kind (toggle visibility, re-layout) + edge colour key.
- Controls (zoom in/out/fit), MiniMap, background dots.
- Click a node → right panel with fields and links: task → `/tasks/[taskId]`, `/evidence/[taskId]`;
  evidence → `/evidence/record/[id]`; release → `/deployments/releases/[id]`; approval → `/inbox?kind=approval`;
  AC / work → `/work/[id]#spec`.

## Errors
Each query fails independently: the graph draws what it has and shows an `ErrorPanel` for each failed part. Cycles
or unknown dependencies from `layoutDag` show a warning.

## Tests
Unit tests for `buildLineageGraph`: node/edge composition, dedupe, rooting of orphan tasks, unexamined ACs,
missing inputs (no spec / no plan / no traceability), and kind filtering.
