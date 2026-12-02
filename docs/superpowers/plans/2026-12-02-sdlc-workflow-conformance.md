# SDLC workflow conformance — implementation plan (2026-12-02)

Goal: make the delivery lifecycle follow the 8-stage AI SDLC flow end to end (Requirement Analysis → Product
Specification → Architecture & Design → UI/UX → Development → Testing & QA → Deployment & Release → Monitoring →
feedback into the backlog, as a loop). Source: the conformance review of 2026-12-02.

## Phase 1 — flow bugs that break the loop (DONE)

| # | Fix | Where |
|---|---|---|
| 1 | Rework: a work item left `in_progress` (release changes requested) or `rolled_back` gets a new lifecycle run (same workflow id, `ALLOW_DUPLICATE` only for rework) that re-specifies with the feedback, re-plans under a new plan round and executes again | proto `ReworkRequest`; orchestrator `server.go`, `lifecycle.go` (`startRework`), platform `LifecycleService.rework`, REST `POST /v1/work-items/:id:rework`, tRPC `workItems.rework`, console Rework button, migration 0032 |
| 1b | Re-plan / rework seal a NEW platform plan id (`wf_<wi>_r<n>`) superseding the started plan (a started plan is immutable — re-plan was broken against the real platform) | `UpsertPlanIn.PlanRound`, `orchestratorPlanToDescriptor`, `WorkflowService.upsertPlan({supersede})` |
| 3 | A configured publisher that cannot integrate the task heads blocks the release (escalation retry/cancel); the release approval package shows the integrated result | `wil-publish-blocking`, `result.go` |
| 4 | Release gates not passing ≠ rolled back: without a real rollback the item stays `releasing` (`release_pending` + escalation); `release_rolled_back` from ReleaseWorkflow moves it to `rolled_back` | `wil-release-pending`, `rel-rollback-notify` |
| 5/7 | Role task gates never empty (read-only at T0 → G1); reviewer/security/verifier skip G4/GD (no diff) — Go and platform agree | `domain.RoleTaskGates`, `gates.ts taskGates`, `wil-read-only-task-gates` v3 |
| 6 | Monotonic spec version (retry never repeats a spec_replay key) | `lifecycle.specVer` |
| 9 | Clarification questions beyond the per-round cap are carried over | `wil-question-carryover` |
| 11 | Spec approval package shows behaviours, rules, constraints, open questions | `lifecycle.specify` |

## Phase 2 — Testing & QA (stage 6) + development PR (stage 5) (DONE)

| Fix | Where |
|---|---|
| Work-item gate **GQ (QA sign-off)**: every AC proven at its proof level across tasks, verifier passed, no blocking findings; QA report (verdict, AC coverage, bug reports); T2+ needs a human `qa_signoff` approval | platform `evidence/qa-report.ts`, `gates.ts`, `evidence.service.ts`, migration 0033; REST `GET /v1/work-items/:id/qa-report`, tRPC `workItems.qaReport` |
| `verifying` is real: `verifying → awaiting_approval` (`qa_passed`) needs GQ; failure → re-plan (`needs_fix`) / retry / cancel escalation | orchestrator `wil-qa-signoff` (`workflows/qa.go`), `state-machines.ts` guard |
| Result branch pushed + pull request opened after integration; PR in the release package and console Result | `wil-pull-request`, platform `OpenResultPullRequest`, gateway `github.result_pr`, `docs/modules/reviews.md` |
| UI acceptance criteria get e2e (T2+) and a11y (T3+) verification methods | Python `product/spec.py ensure_ui_methods` |
| Console "Quality" section | `apps/console/app/work/[id]/qa-section.tsx` |

## Phase 3 — Architecture & UI/UX design (stages 3–4) (DONE)

| Fix | Where |
|---|---|
| Contract-first design task for T2+ plans with API/UI/data ACs | Python `product/planning.py` (`needs_contract_first`, DATA_WORDS) |
| **UI/UX designer role** (`designer`, read-only, SE0): `T-design` task for T2+ plans with UI ACs, output `ui-spec@1` (`ui://<wi>/spec`) | `agents/roles/designer.*`, skills ux-flows / wireframing / accessibility-review, proto `AGENT_ROLE_DESIGNER`, memory profile + context template, migration 0036 |
| **Design review gate**: a T2+ design task (designer, or architect with an output contract) needs a human `design_review` approval; changes requested → task `needs_fix` with the comment as guidance | orchestrator `wil-design-review` (`workflows/design.go`), `state-machines.ts` (`design_changes_requested`) |
| The design artifact itself (not only its URI) flows to downstream builders | harness `TaskOutcome.output_json`, `claimcheck.go designArtifact`, Python `graph.upstream_artifacts` → `<design-artifact>` in the contract goal |

## Phase 4 — Requirements & backlog (stages 1–2) (DONE)

| Fix | Where |
|---|---|
| Spec carries **typed requirements** BR-n / FR-n / NFR-n (business rules stay in `rules`), shown in the spec approval | proto `ai.Requirement`, Python `product/requirements.py`, orchestrator `model.Requirement`, console `approval-details.tsx` |
| **Contradiction detection** (same quantity with different values for the same subject; SHALL vs SHALL NOT) → open questions, blocking from T2 | `product/requirements.py contradictions` |
| `discovery` is a real step: `Discover` RPC returns the discovery brief (problem, JTBD, stakeholders, workflow, data, metrics, MoSCoW, assumptions); from T3 a human **G0 discovery sign-off** (`discovery_signoff`) before clarification, changes requested → discovery re-runs with the comment (≤3) | proto `Discover`, Python `IntelligenceServicer.Discover`, orchestrator `wil-discovery-signoff` (`workflows/discovery.go`) |
| Backlog hierarchy, business priority, requirement dependencies, attachments fed to Clarify/DraftSpec, PRD view | see `docs/modules/backlog.md` |

## Phase 5 — Release & Monitoring loop (stages 7–8) (DONE)

| Fix | Where |
|---|---|
| Monitoring ingestion (Alertmanager / Sentry-compatible webhooks, health polling), incidents with classification, AI root-cause proposal, automatic bug work items | platform `src/monitoring/*`, migration 0034, console monitoring pages, `docs/modules/monitoring.md` |
| **Release notes generated** from the release's work items (result commit, files, ACs and their tests) when none are given; each published result attached as artifact `wi/<id>@<commit12>` (digest = sha256 of the result diff) | platform `deployments/release-notes.ts`, `EvidenceService.workItemResult` |
| Lessons consolidated on **every** terminal outcome that executed work (failed / cancelled / rolled back / changes requested), not only Done | orchestrator `wil-terminal-consolidate` |

Not automated on purpose: a release is still assembled by a human from releasable work items (the lifecycle waits for
the verified deployment, `wil-await-release`); auto-creating releases per work item is a deployment-policy decision.

## Phase 6 — Agent organisation, harness coverage, autonomy (DONE)

Against the "Hybrid Multi-Agent" design (Master Orchestrator → Team Supervisors → Specialized Agents; harness as a
cross-cutting layer; 6 quality gates; end-to-end traceability; Human as Requester).

| Fix | Where |
|---|---|
| Gate 4 Code Approval: PR approvals (tier `minReviewers`, current head) + CI checks in GQ; the result PR is merged after the release approval (`wil-qa-pr-wait`, `wil-merge-result`) | `docs/modules/reviews.md` |
| Stage 1–2 agents (Discover/Clarify/DraftSpec/PlanWork/ReplaySpec) run as agent runs of real roles: persona + role memory, per-role budget, OTel span, `agent_run` evidence | `product/agent_run.py`, intelligence README |
| Specialist roles: database, frontend, backend, monitoring, ai_engineer, integration, compliance, test_planner, estimator, supervisor (23 roles, 8 teams); T-data + migration safety, FE/BE split, test plan, compliance review | `docs/modules/agent-organization.md` |
| Team Supervisors: `T-sup-<team>` reviews member outputs (`team-review@1`), reopens members with guidance (`wil-team-supervisor`) | `workflows/team_review.go`, `agents/graph.py` |
| Post-implementation API spec sync (`api-spec@1`, drift vs approved contract) | harness `loop/apispec.go` |
| Monitoring Agent: AI RCA proposal (`AnalyzeIncident`) next to the deterministic RCA | `docs/modules/monitoring.md` |
| Product Agent: backlog decomposition proposals (human/policy accepted); parent PRD goals flow to stories | `docs/modules/backlog.md` |
| End-to-end traceability graph (project → epic → story → BR/FR/NFR → design → task → agent run → commit/PR → test → release → incident → feedback) with gap detection | `docs/modules/traceability.md` |
| Deployment drivers docker / kubernetes / aws-ecs + cloud cost guardrails (human approval for cost above threshold, scale-up, first production) | `docs/modules/deployments.md` |
| Project-level Master Orchestrator `ProjectLifecycle` + autonomy by decision class (`supervised` / `requester` mode, decision log) | `docs/modules/project-orchestrator.md`, `docs/modules/autonomy.md` |
