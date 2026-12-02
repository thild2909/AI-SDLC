# Autonomy by decision class

The autonomy policy decides who settles an Inbox item (an approval, a question or an escalation): the human, or the platform acting on the human's behalf. The decision depends on the item's **decision class** and on the project's **autonomy mode**. The platform is the source of truth. The policy is in `services/control-plane/platform/src/project-runs/autonomy.ts`. It is pure code, and the rule names it returns are what the decision log records.

## Modes

| Mode | Who decides |
|---|---|
| `supervised` (default) | This is today's behaviour. Humans decide whatever the risk tier requires. The per-work-item autopilot ("Autonomous" in the console) still works as before. |
| `requester` | The human is asked only for `business_critical` decisions. Routine and reversible technical decisions are taken by policy, and each one is written to the decision log with its action, class, rule, evidence and reversibility. |

The mode is a project setting: `core.projects.autonomy_mode` (migration 0045). Only a lead or admin can change it, with `PUT /v1/projects/{id}/autonomy`. A project run carries its own mode, and that mode wins for the epic and every story under it (`AutonomyService.contextFor`).

## Decision classes

| Action | Class | Subtype | In requester mode |
|---|---|---|---|
| `plan:<work item>` | routine_technical | | policy |
| `qa_signoff:<work item>`, when GQ evidence is passing | routine_technical | | policy |
| task SE0–SE1 and in-sandbox tool calls | routine_technical | | policy |
| technical clarification question | routine_technical | | policy (recommended option, logged as an assumption) |
| `design_review:<task>` | reversible_technical | | policy |
| `project.backlog_accept` (decomposition) | reversible_technical | | policy (the backlog stays editable) |
| `release:<story>` and result PR merge at T0–T2 | reversible_technical | | policy |
| SE2/SE3 below T3; story escalations (retry or replan) | reversible_technical | | policy, bounded |
| `deploy:<release>:<internal or staging env>` | reversible_technical | | policy (`internal_or_staging_deploy`) |
| `project.prd`: PRD and scope, once per run or epic | business_critical | requirements | human |
| `spec:` and `discovery_signoff:` of stories | business_critical | requirements | policy once the PRD is confirmed (`covered_by_prd_confirmation`), otherwise human |
| project-level or business questions (cost, pricing, legal, go-live, …; English and Vietnamese) | business_critical | requirements | human |
| `project.budget`, `budget.extend`, purchases | business_critical | financial | human |
| `deploy:<release>:<prod / live / public / customer env>`, `project.release`, `release:` at T3+ | business_critical | production_release | human |
| SE4, two-person rule, destructive data changes | business_critical | irreversible_data | human (two distinct humans) |
| `waive:<gate>`, risk acceptance | business_critical | security_risk | human |
| contracts, vendors, external commitments | business_critical | external_commitment | human |

`GET /v1/autonomy/policy` (or tRPC `projectRuns.policy`) returns this table.

## Where the policy acts

- **Autopilot decider** (`src/inbox/autopilot.ts`). Every sweep scans the tenants that have an autopilot work item, a requester-mode project, or an active requester run (`DECIDER_SCOPE` in `src/workers.ts`). In requester mode:
  - Technical approvals are decided through the normal human path. The actor is the minted autopilot principal on behalf of the requester, so separation of duties and `decided_by ≠ requested_by` still hold.
  - Technical questions are answered with the recommended option.
  - Escalations are classified. An escalation at epic or feature level is always `business_critical` (`project_level_escalation`).
  - Business-critical items are left open. An `asked_user` entry is logged once for each such item.
- **GQ result-PR rule** (`src/evidence/qa-report.ts`). In requester mode, missing human PR approvals count as satisfied by policy (`requester_mode_ai_review_and_verifier`) when two conditions hold: the verifier passed, and every non-verifier task that requires G4 (the AI review) completed with G4 passing. CI and changes-requested still block. `EvidenceService.autonomy.prPolicyApproved` logs the decision.
- **ProjectLifecycle** (see [project-orchestrator.md](project-orchestrator.md)). The workflow asks the `classify` step about project-level actions and logs its own decisions: automatic rework, assumptions taken on answer timeout, the acceptance rule, and the release.

## Decision log

`work.autonomy_decisions` (0045) is append-only for the application role: `UPDATE` and `DELETE` are revoked, and rows are isolated per tenant by RLS. Each row records:
- action, decision class, subtype, rule, outcome (`auto_approved`, `auto_answered`, `auto_resolved` or `asked_user`), mode, reversible, evidence, reason and `decided_by`
- the project, run, work item and Inbox item it concerns

Ids are deterministic (`decisionIdOf`), so retries never duplicate a row. Every insert also emits `autonomy.decided` in the same transaction.

Reading the log:
- REST: `GET /v1/projects/{id}/autonomy/decisions[?runId=&limit=]`
- tRPC: `projectRuns.decisions`
- console: the project run page (`/projects/{id}/run`)

## What always stays human

These stay with a human in every mode:
- production release at T3+ and to any production environment
- security-risk acceptance (waivers)
- SE4 and two-person approvals
- financial decisions
- PRD and scope confirmation

Agents can never approve. The Inbox refuses non-human approvers, and ProjectLifecycle ignores signals from agent, harness or system actors.
