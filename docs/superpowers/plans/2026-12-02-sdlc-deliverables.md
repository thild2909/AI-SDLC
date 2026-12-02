# SDLC deliverables as records — review + implementation plan (2026-12-02)

Requirement: every work item that goes through the 7 SDLC steps must leave a complete, versioned **record** for each
deliverable of each step, and the Workspace must show them like a design tool (chat left, live preview right: step
rail → deliverable list → rendered document / diagram / wireframe / clickable prototype).

## 1. Review findings (consolidated)

Steps 1–2
- R1 The AI spec (BR/FR/NFR, rules, constraints, behaviours, ACs, open questions) is never written to a platform table for
  orchestrator-driven work items; it lives in Temporal state and (T1+) in the `spec:<wi>` approval package only. T0:
  nothing persisted at all.
- R2 Business rules are untyped and never stored outside the approval package.
- R3 Discovery brief body is dropped below T3 and never stored in evidence (only ready/gaps/topics).
- R4 No per-work-item read of the spec package (inbox has no workItemId filter).
- R5 Story ACs from decomposition are free text in the description.
- R6 PRD exists only for project runs; `prdSummary` drops rules.

Steps 3–4
- D1 Design outputs (`design-note@1`, `ui-spec@1`, `data-model@1`, `test-plan@1`) are kept only as
  `evidence.summary` JSON **cut at 2000 chars** (`grpc/server.ts`) — large designs are lost.
- D2 `security-report@1` (threat model) is validated then discarded (not in harness `DesignSchemas`).
- D3 T0/T1 work items get no architecture / threat model / UI / data tasks at all; threat model only from T3.
- D4 No architecture diagram, TDD, ERD diagram, wireframe, prototype or design system rendering anywhere.

Steps 5–7
- C1 Reviewer (`review-verdict@1`), QA (`test-report@1`), DevOps (`change-plan@1`) structured reports are discarded.
- C2 Result (branch, commit, PR, change set, release) not on the work item; needs several lookups.
- C3 Releases / deployments cannot be listed per work item.
- C4 No image build, no CI pipeline generation, no automatic release of a single work item (deployment-policy decision,
  left to the user — see report).

Workspace
- W1 The Workspace has no view of deliverables; a conversation is not linked to the work items it created.

## 2. Design

**Record store** `work.deliverables` (migration 0061): one row per (tenant, work item, kind, version); full content
(`content` text, rendered) + structured `data` jsonb + `format` (markdown | mermaid | html | json) + `status`
(draft | in_review | approved | superseded) + `source` + `produced_by`. RLS by tenant.

**Producers**
1. Orchestrator emits event `deliverable.recorded` (payload below) with the FULL structured source:
   discovery brief, spec (every tier, every version, status draft → approved), plan, PRD (project runs).
2. Platform captures harness `harness_completion` evidence `data.design_artifact` (+ `output_schema`) **before** the
   2000-char cut and records it as a deliverable source (design-note, ui-spec, data-model, test-plan, security-report,
   test-report, review-verdict, change-plan).
3. Harness keeps the structured output of security / QA / reviewer / devops roles (`DesignSchemas` extended).
4. Planning: architecture contract + threat model for every tier; designer task whenever the spec has UI ACs and
   database task whenever it has data ACs (any tier); test plan for every tier.

**Event payload** `deliverable.recorded` (eventVersion 1, workItemId set on the envelope):
```json
{ "source": "discovery_brief" | "spec" | "plan" | "prd",
  "version": 3, "status": "draft" | "in_review" | "approved",
  "produced_by": "product" | "planner" | "orchestrator",
  "data": { ...the structured object as the orchestrator has it (model.Spec / DiscoveryBrief / domain.Plan, JSON) } }
```

**Derivation** (platform `deliverables/derive.ts`, pure, unit tested): source objects → the 32 catalog deliverables.
Steps 5–7 are derived on read from existing platform data (plan, review change sets + findings, qaReport, evidence,
releases containing the work item, release notes, deployments, rollbacks).

**API** tRPC `deliverables.forWorkItem({ workItemId })` → `{ workItemId, title, status, steps: Step[] }`,
`Step = { step: 1..7, key, title, objective, state: 'done'|'in_progress'|'pending'|'blocked', items: Deliverable[] }`,
`Deliverable = { kind, title, state: 'ready'|'pending'|'not_applicable'|'missing', reason?, format, content?, data?,
version?, status?, producedBy?, source?, updatedAt?, href? }`; `deliverables.forThread({ workItemIds })` → list summary.

**Console** `components/workspace/deliverables/*`: Lovable/Claude-Design style right pane (Preview / Records tabs,
step rail with counts, deliverable list, viewer: markdown, mermaid diagrams, sandboxed HTML wireframes + clickable
prototype, JSON). The conversation's work items are found from its proposals / tool results.

## 3. Catalog (32)

| Step | Deliverables |
|---|---|
| 1 Requirement Analysis | business_requirements, functional_requirements, non_functional_requirements, business_rules (+ supporting: clarifications, discovery_brief) |
| 2 Product Planning & Specification | prd, product_backlog, epics_features_stories, acceptance_criteria |
| 3 System Architecture & Design | architecture_diagram, database_erd, api_specification, technical_design_document, security_design |
| 4 UI/UX Design | user_flows, wireframes, ui_designs, interactive_prototype, design_system |
| 5 Development & Implementation | source_code, database_migrations, api_implementations, pull_requests, code_review_reports |
| 6 Testing & QA | test_cases, automated_test_scripts, test_execution_reports, bug_reports, qa_signoff |
| 7 Deployment & Release | cicd_pipeline, deployment_artifacts, release_notes, production_deployment |

## Post-integration review fixes (2026-12-02)

| # | Defect | Fix |
|---|---|---|
| 1 | A rework run recorded its brief / plan as v1 again: overwrote round 1 and inherited its `approved` status | orchestrator `reworkBase()` offsets brief / plan versions by `round × 100` (same as the spec) |
| 2 | Share links lost `?kind=` (focus reset on mount) | pane resets the focus only when the work item actually changes |
| 3 | Polling re-derived up to 20 work items (diffs included) every 10–20 s | 8 s per-work-item memo in `DeliverablesService`, dropped on every new record; ≤300 files per change set |
| 4 | `<` / `>` shown as `&lt;` / `&gt;`; `\|` in table cells split columns | `mdText` no longer HTML-escapes (all HTML / docx exports escape); console table parsers honour `\|` (`lib/markdown-table.ts`) |
| 5 | Zip-slip in the code "Files" export; CSV formula injection | `zipPath()` drops `.`/`..`/drive parts; CSV cells starting with `= + - @` are quoted |
| 6 | Fallback (pre-capture) rows duplicated captured ones | fallback skips tasks whose output was captured |
| 7 | A throwing supporting builder failed the whole view | try/catch like the catalog builders |
| 8 | `verifier_waits` raised on a model plan with a task after the verifier (and could cycle) | sinks computed without an intermediate `WorkPlan`; the verifier never waits for its own descendants |
| 9 | Release links pointed at `/releases/<id>` | `/deployments/releases/<id>` (console route) |
