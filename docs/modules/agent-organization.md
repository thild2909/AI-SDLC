# Agent organization: teams, supervisors and specialists

Target architecture: **hybrid multi-agent**.

```
Master Orchestrator (Temporal WorkItemLifecycle + LangGraph FeatureGraph)
  └── Team Supervisors (role `supervisor`, one per team, task `T-sup-<team>`)
        └── Specialized Agents (roles in agents/roles/*.json)
```

The Master Orchestrator owns leases, gates, verification and every state change (`completed` is set only by the
orchestrator). The FeatureGraph coordinates the agents of one work item. A team supervisor is a read-only agent
(SE0, output `team-review@1`). It reviews its team's member tasks together and decides per member `pass` or
`needs_fix`. It never edits code. The orchestrator routes each `needs_fix` back to the member that owns it.

## Teams and the role → team map

`services/intelligence/ai/src/msn_ai/core/teams.py` is the single source. These copies mirror it, and their tests
compare against it:

- Go: `services/control-plane/orchestrator/internal/domain/teams.go` (`teams_test.go`)
- Platform: `services/control-plane/platform/src/common/teams.ts` (`test/teams.test.ts`)
- Console: `apps/console/lib/agents.ts` (`teamOf`, `groupByTeam`; the plan's task table on the work item page is
  grouped by team)

| Team | Roles | Supervised members |
|---|---|---|
| product | product, ba, planner, estimator | not plan tasks today |
| architecture | architect, database | design gates: reviewed by the human design review instead |
| design | designer | design gate: reviewed by the human design review instead |
| development | developer, frontend, backend, ai_engineer, integration | all builder tasks |
| qa | test_planner, qa, reviewer*, verifier* | test plan + QA automation |
| security | security, compliance | security review + compliance review (not the threat model, which gates builders) |
| devops | devops, release*, monitoring | devops tasks |
| knowledge | docs | docs tasks |

\* Never supervised (`UNSUPERVISED_ROLES`). The reviewer and the verifier are independent gates over the team's
combined result, and release runs behind its own approval. The `orchestrator` and `supervisor` roles belong to no
team.

## Roles added for the organization (proto `AgentRole` 19–24)

| Role | Kind | Output | When it is planned |
|---|---|---|---|
| `ai_engineer` (19) | builder, SE1 | completion-claim@1 (+ api_spec) | Any tier: AC slices about LLM / RAG / embeddings / vector stores / AI agents / AI models / prompt templates (`AI_WORDS`) |
| `integration` (20) | builder, SE1 | completion-claim@1 (+ api_spec) | Any tier: AC slices about webhooks, OAuth/SSO providers, payment gateways, external APIs, SDKs, sync (`INTEGRATION_WORDS`). Waits for `T-contract` when one exists |
| `compliance` (21) | read-only, SE0 | compliance-review@1 | T2+: `T-compliance` when ACs, constraints, rules or NFRs mention personal data, PII, GDPR, consent, retention, permissions or audit. Runs after the builders, like `T-secreview` |
| `test_planner` (22) | read-only, SE0 | test-plan@1 | T2+: `T-test-plan` before the QA automation tasks (every QA task depends on it). Runs after the design gates and the API builders, so it plans against the actual api-spec |
| `estimator` (23) | read-only, SE0 | estimate@1 | Not a plan task. Used by the project orchestrator for effort estimation (size, effort range in hours, confidence, assumptions per story) |
| `supervisor` (24) | read-only, SE0 | team-review@1 | T2+: see below |

## Planner rules (`msn_ai/product/planning.py`)

`rule_plan` and `consensus` (for model plans too) apply the following rules. Each step is idempotent.

- **Slices** (`builder_split`). First, AI ACs go to `ai_engineer` and integration ACs go to `integration`, at any
  tier. An AC that names both goes to `ai_engineer`. The rest is split as before: at T2+ into frontend (UI) and
  backend (API/data), and otherwise to the generalist developer. The parts of one slice get disjoint ownership
  (`src/<slice>/{ui,server,ai,integrations,core}/**`). Model plans are re-roled the same way (`with_specialists`).
- **T0/T1**: builders only. You get AI and integration slices, but no test plan, compliance review or supervisors.
- **T2**:
  - The contract, data model and UI spec gates work as before.
  - `T-test-plan` comes before the QA tasks.
  - `T-compliance` is added when the compliance words match.
  - Supervisors are added (rule below).
  - Review and verifier come last.
- **T3+**: the same as T2, plus:
  - The threat model and `T-secreview` as before.
  - With compliance, a security supervisor reviews `T-secreview` and `T-compliance`. The threat model is excluded
    because it gates the builders.
- **Supervisors** (`with_supervisors`, T2+). A team gets `T-sup-<team>` when it has at least 2 supervised member
  tasks. Development also always gets one when the plan splits frontend from backend or the data model.
  - Teams whose members are all design gates (architecture, design) get no supervisor. The human design review
    (`wil-design-review`) already holds them, and a supervisor there would make the frontend wait for the data
    model.
  - A member that other work needs *before* a later member is excluded (e.g. the threat model).
  - Tasks of other teams that depended on a member now depend on the supervisor. For development this *replaces*
    each builder dependency, so QA, test plan, docs, review and compliance consume the reviewed result. For the
    other teams it is added.
  - The verifier waits for every new sink.

Example, T2, ACs = UI + API/data + LLM + Stripe webhook:
`T-contract → T-data / T-design → {T-01-ai, T-01-fe, T-01-be, T-02-int, T-02-dev} → T-sup-development →
T-test-plan → {T-01-qa, T-02-qa} → T-sup-qa → T-review / T-compliance → T-verify`.

## Supervisor loop (orchestrator `wil-team-supervisor`)

1. The supervisor's contract carries each member's result: the harness output `result_summary`, plus its api-spec
   and the upstream design artifacts. It never gets the members' conversations. The supervisor returns
   team-review@1: `members[{task_id, verdict, guidance, findings}]`, `integration_findings[]` (frontend calls vs the
   actual API, backend vs data model / UI spec, tests vs test plan) and `summary`.
2. The graph's exec node parses the review. Members marked `needs_fix`, restricted to the supervisor's own
   dependencies, are exposed on the node: `GraphNodeResult.outcome = "team-review@1 {json}"` while it awaits
   verification.
3. The orchestrator's `verifyTask` evaluates the supervisor's gates and then calls `teamReview` (versioned with
   `workflow.GetVersion("wil-team-supervisor")`). For each reopened member it does this:
   - The member goes `completed → needs_fix` (reason `team_review_needs_fix`, platform state machine) with the
     guidance.
   - The supervisor goes `verifying → needs_fix`.
   - The graph gets the verdict `{verdict: needs_fix, reopen: {member: guidance}}`.
4. The graph puts the supervisor in `awaiting_members` and each reopened member back to `lease_requested` with the
   guidance `Team review by T-sup-…: …`. The member runs its normal repair loop: new lease, new session, gates and
   verification. A reopened member also gets its sibling members' api-specs, so the frontend repairs against the API
   the backend actually built. When it finishes it routes back to the supervisor, not to its own done node (its
   dependants are behind the supervisor anyway).
5. When every reopened member has completed, the supervisor re-runs (`Re-review the team after the repairs of …`).
   If a member failed or was cancelled, the supervisor fails or is cancelled too.
6. The rounds are bounded by the supervisor's repair budget. At the limit the orchestrator escalates: `retry`
   extends the budget, `cancel` stops, `replan` re-plans.

Old runs never reach the version marker (their plans have no supervisor), and the replay test passes.

## Post-implementation API spec sync (api-spec@1)

Flow: backend completes → task completion event → frontend / QA / test planner / docs get the API that was actually
built.

- Backend, integration and AI-engineer tasks with API ACs (an `api_test` method, or API words) must put `api_spec` in
  their completion claim: an OpenAPI 3 subset with `paths → method → {summary, security, request_body, responses}`
  and `security_schemes`. The contract compiler says so in the goal.
- The harness-runner (`internal/loop/apispec.go`) validates the spec. It then checks drift against the approved
  `T-contract` design artifact in the goal:
  - A removed or changed endpoint (request or response shape) is high severity. At T2+ it blocks the claim
    (`api_drift`); below T2 it is only recorded.
  - An added endpoint is recorded as info.
  - The spec and all findings are recorded in the task's `harness_completion` evidence (`api_spec`, `api_drift`,
    `result_summary`), and the builder's `TaskOutcome.output_json` is `{result_summary, api_spec}`.
- The graph's `upstream_artifacts` passes the actual api-spec of every upstream builder to dependent tasks, as
  `<api-spec task=…>`. When an actual spec exists it replaces the architect's design-time contract artifact.

## The 33 logical agents

| # | Logical agent | Team | Realised by |
|---|---|---|---|
| 1 | Master Orchestrator | — | System: Temporal `WorkItemLifecycle` + LangGraph FeatureGraph |
| 2 | Team Supervisor (×8 teams) | each | Role `supervisor` (task `T-sup-<team>`, skill team-supervision) |
| 3 | Product Manager | product | Role `product` (product-discovery, problem-framing) |
| 4 | Business Analyst | product | Role `ba` (ears-writing, gherkin) |
| 5 | Requirements Clarifier | product | Role `ba` + Intelligence `Clarify` / `ReplaySpec` (msn_ai.product.spec) |
| 6 | Backlog Decomposer | product | Role `product`: `DecomposeBacklog` program |
| 7 | Work Planner | product | Role `planner` + rule planner `planning.py` (rule_plan, consensus) |
| 8 | Estimator | product | Role `estimator` (estimate@1, skill estimation) |
| 9 | Prioritizer | product | Planner skill critical-path + `prioritize()` |
| 10 | Solution Architect | architecture | Role `architect` (c4-modeling, adr-writing) |
| 11 | API / Contract Designer | architecture | Role `architect`: design-note@1 interface contract (`T-contract`) |
| 12 | Data Architect | architecture | Role `database` (erd-modeling, migration-safety, rollback-planning) |
| 13 | UX / UI Designer | design | Role `designer` (ux-flows, wireframing) |
| 14 | Accessibility Reviewer | design | Designer skill accessibility-review |
| 15 | Frontend Engineer | development | Role `frontend` |
| 16 | Backend Engineer | development | Role `backend` (+ api-spec-sync) |
| 17 | Generalist Developer | development | Role `developer` |
| 18 | AI Engineer | development | Role `ai_engineer` (llm-engineering) |
| 19 | Integration Engineer | development | Role `integration` (integration-patterns) |
| 20 | Migration Engineer | development | Role `backend` + skill migration-safety (owner of `migrations/**`) |
| 21 | Test Planner | qa | Role `test_planner` (test-planning, test-design) |
| 22 | QA Automation Engineer | qa | Role `qa` |
| 23 | Code Reviewer | qa | Role `reviewer` (code-review) |
| 24 | Independent Verifier | qa | Role `verifier` (cross-vendor at T2+) |
| 25 | Flaky-Test Triager | qa | QA skill flaky-test-triage + harness failure attribution |
| 26 | Security Reviewer / Threat Modeler | security | Role `security` (threat-modeling, sast-triage) |
| 27 | Compliance Reviewer | security | Role `compliance` (privacy-review) |
| 28 | Dependency Auditor | security | Security skill dependency-audit |
| 29 | DevOps / IaC Engineer | devops | Role `devops` (terraform, ci-pipelines, container-hardening) |
| 30 | Release Manager | devops | Role `release` + Temporal release workflow |
| 31 | Monitoring / SRE (incident RCA) | devops | Role `monitoring` (incident-triage, root-cause-analysis) |
| 32 | Technical Writer | knowledge | Role `docs` (technical-writing, docs-sync) |
| 33 | Knowledge Curator | knowledge | System: memory engine (consolidation, governance) + traceability |

## Not done yet

- The supervisor verdicts travel in `GraphNodeResult.outcome` with a `team-review@1 ` prefix. A dedicated proto field
  would be cleaner, but ai.proto is owned elsewhere.
- Compliance findings are recorded in evidence, but they are not yet a platform gate input. The security report is
  not one either.
- API drift findings are claim blockers plus evidence. They are not platform findings.
