// Package workflows contains the Temporal workflows of the orchestrator. Workflow code is deterministic and does
// no reasoning: every judgement comes from an activity (IntelligenceService, EvidenceService gates, humans via
// signals) and every side effect goes through an activity. Pure rules come from internal/domain.
package workflows

import (
	"fmt"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
)

// Version markers (workflow.GetVersion). Add a new change id + branch for every behavioural change to a running
// workflow; never edit the code path of an existing version. See README "Versioning".
const (
	changeBaseline  = "wil-baseline"
	versionBaseline = workflow.Version(1)
	// wil-await-release: at `releasing`, T2+ work items whose release gates do not pass yet wait for a deployment's
	// `release_verified` signal (ReleaseWorkflow records smoke/canary/telemetry evidence) and re-evaluate G5/G6.
	changeAwaitRelease  = "wil-await-release"
	versionAwaitRelease = workflow.Version(1)
	// wil-terminal-cleanup: every non-done terminal status (failed, rejected, rolled_back, changes_requested — not
	// only expired/cancelled) stops the graph thread and cancels open tasks (releasing their leases: LeaseRecovery only
	// sweeps running lifecycles), and moves the work item to the terminal state valid from where it stands.
	changeTerminalCleanup  = "wil-terminal-cleanup"
	versionTerminalCleanup = workflow.Version(1)
	// wil-replan: during execution a SPEC/plan-level failure attribution (needs_input / graph failure reason) or a
	// human "replan" escalation decision stops the graph thread, cancels the open tasks, calls PlanWork again with
	// the failure context and starts a new graph run — at most Options.MaxReplans times, then the escalate path.
	changeReplan  = "wil-replan"
	versionReplan = workflow.Version(1)
	// wil-spec-escalation-wait: when G1 is not reached after MaxSpecAttempts, or clarification does not converge,
	// the escalation's Retry / Cancel options are honoured — the workflow waits for the human decision (retry = one
	// more round with the gaps as questions; anything else = rejected) instead of rejecting immediately, which left the
	// escalation's buttons dead ("workflow execution already completed").
	changeSpecEscalationWait  = "wil-spec-escalation-wait"
	versionSpecEscalationWait = workflow.Version(1)
	// wil-read-only-task-gates: tasks of read-only roles (architect, ba, planner, product) are completed on G1 only —
	// they cannot run checks, so G2/G3 blocked them forever (repair loop → escalation).
	changeReadOnlyTaskGates  = "wil-read-only-task-gates"
	versionReadOnlyTaskGates = workflow.Version(1)
	// v2: read-only roles also skip G4 (review) and GD (diff audit): they produce no code diff to review or audit.
	versionReadOnlyTaskGatesV2 = workflow.Version(2)
	// v3: no-diff roles (reviewer, security, verifier) skip G4/GD too (their change review is always an empty run), and
	// a role whose gates are all dropped (read-only at T0) is bound to G1 instead of an empty set that never passes.
	versionReadOnlyTaskGatesV3 = workflow.Version(3)
	// wil-graph-inbox-items: a needs_input node whose Inbox item the harness already opened (escalation / in-session
	// approval) is decided on THAT item (no second "graph interrupt" question); gate approvals (needs_human) become
	// real approvals with the task's side-effect class; harness escalations count against the task's repair budget
	// (limit → orchestrator escalation retry | cancel | replan); "cancel" ends the task instead of re-running it.
	changeGraphInboxItems  = "wil-graph-inbox-items"
	versionGraphInboxItems = workflow.Version(1)
	// wil-wait-lease-renewal: while the workflow waits for a human / autopilot decision during execution, the leases
	// it holds are renewed every TTL/3 (before, renewals only ran inside AwaitGraph, so every lease expired during a
	// wait); a refused renewal is processed like a lease_expired signal.
	changeWaitLeaseRenewal  = "wil-wait-lease-renewal"
	versionWaitLeaseRenewal = workflow.Version(1)
	// v2: the lease of a task being verified (status verifying: its design review / team review waits for a decision)
	// is renewed too. Before, a review longer than the lease TTL let the lease lapse, TransitionTask(completed) was
	// refused with STALE_FENCING_TOKEN and the whole work item failed and was cancelled (2026-12-03).
	versionWaitLeaseRenewalV2 = workflow.Version(2)
	// wil-verify-lease-reclaim: the completion of a verified task refused with STALE_FENCING_TOKEN (its lease lapsed
	// anyway, e.g. the orchestrator was down longer than the TTL) re-claims a lease under a NEW token and completes with
	// the gates and review it already passed, instead of failing — and cancelling — the work item.
	changeVerifyLeaseReclaim  = "wil-verify-lease-reclaim"
	versionVerifyLeaseReclaim = workflow.Version(1)
	// wil-graph-process-restart: a graph run the AI service lost because its process restarted (a deploy, an OOM
	// kill) resumes from its last checkpoint and is NOT a graph failure: it no longer counts toward MaxGraphRestarts,
	// which escalated a healthy work item after three deploys (2026-12-03). Bounded separately (maxGraphProcessRestarts)
	// so a crash loop still escalates.
	changeGraphProcessRestart  = "wil-graph-process-restart"
	versionGraphProcessRestart = workflow.Version(1)
	// wil-docs-review: the writers of a documentation-only plan (role docs, T-<nn>-docs) hold their documents for the
	// requester's review before completing, at every tier (their ACs are also proven by the harness's documentation
	// checks under G3).
	changeDocsReview  = "wil-docs-review"
	versionDocsReview = workflow.Version(1)
	// wil-docs-proof-waiver: a document task whose gates fail ONLY because G3's proof level is below the tier's (the
	// harness's documentation checks prove an AC at P2; T2+ asks P3 — no test can prove a document) asks the requester
	// in the conversation whether to accept the documents at that level: an approval `waive:G3` (the platform applies
	// it on re-evaluation). Approved ⇒ gates re-evaluated, then the documents review; rejected ⇒ a repair with the
	// requester's comment. Asked once per task; never for a failed check.
	changeDocsProofWaiver  = "wil-docs-proof-waiver"
	versionDocsProofWaiver = workflow.Version(1)
	// wil-publish-result: once every task is verified, the work item's result (merge of the builder tasks' heads in the
	// integration repository → refs/heads/wi/<work item>) is published with a work-item workspace_diff + change set,
	// best effort (a failure is recorded, never blocks the lifecycle).
	changePublishResult  = "wil-publish-result"
	versionPublishResult = workflow.Version(1)
	// wil-lease-recovery-stale: a lease_expired recovery refused with STALE_FENCING_TOKEN means the old lease is dead
	// anyway (a newer lease superseded it, or it is gone): the task is marked Recovering locally so the scheduler
	// claims a fresh lease, instead of keeping the dead token and failing every later transition of that task
	// (outage of 2026-12-01: harness unreachable → leases expired → tasks stuck "leased", lifecycle failed).
	changeLeaseRecoveryStale  = "wil-lease-recovery-stale"
	versionLeaseRecoveryStale = workflow.Version(1)
	// wil-release-pending: release gates that did not pass at `releasing` no longer mean "rolled back". Without a real
	// rollback (release_rolled_back signal from ReleaseWorkflow) the work item stays `releasing` and the run ends
	// release_pending with an escalation (a later verified deployment finalizes it); a release_rolled_back signal moves it
	// to rolled_back (rework possible). Before, a 30-day wait with nothing deployed was recorded as a rollback.
	changeReleasePending  = "wil-release-pending"
	versionReleasePending = workflow.Version(1)
	// wil-publish-blocking: a work item whose builder tasks changed code must have an integrated result (task heads
	// merged into refs/heads/wi/<id>) before verification/release: a failed or refused publish (merge conflict, harness
	// down) escalates with retry | cancel instead of releasing nothing. The release approval package shows the result.
	changePublishBlocking  = "wil-publish-blocking"
	versionPublishBlocking = workflow.Version(1)
	// wil-question-carryover: clarification questions beyond the per-round cap (≤4) are carried to the next round
	// (blocking first) instead of being dropped with the round's gap questions.
	changeQuestionCarryover  = "wil-question-carryover"
	versionQuestionCarryover = workflow.Version(1)
	// wil-pull-request: after the result is published, a result branch the harness pushed to the project's remote
	// (MSN_HARNESS_RESULT_PUSH) gets its pull request opened / reused through the platform + Tool Gateway (best effort,
	// never blocking); the PR is part of the release approval package (resultSummary).
	changePullRequest  = "wil-pull-request"
	versionPullRequest = workflow.Version(1)
	// wil-merge-result (SDLC stage 5/7 "human approval before merge"): after the release approval is granted and before
	// `releasing`, THE result pull request is merged through the platform + Tool Gateway (pr.merge_result, squash by
	// default), which refuses unless the tier's human PR approvals and CI are satisfied; idempotent when already merged.
	// A refused / failed merge (conflict, approvals, CI, gateway) escalates with retry | cancel | rework; no PR or nothing
	// configured is skipped with a recorded reason. The merge commit is part of resultSummary and the done event.
	changeMergeResult  = "wil-merge-result"
	versionMergeResult = workflow.Version(1)
)

// WorkItemLifecycle is the durable work-item lifecycle (docs/03 §6.1, §16; docs/00 §5):
//
//	intake(AssessRisk) → discovery → clarifying(Clarify ⟲ inbox answers) → DraftSpec + ReplaySpec + G1
//	→ spec approval → PlanWork (contract-first, consensus T3+) + critic → UpsertPlan → plan approval
//	→ in_progress: RunFeatureGraph ⟲ (leases, gate verdicts, interrupts) → verifying → release approval
//	→ releasing (G5/G6) → done → memory consolidation → events.
//
// A `cancel` signal (or Temporal cancellation) at any point runs compensation.
func WorkItemLifecycle(ctx workflow.Context, in model.WorkItemInput) (model.WorkItemResult, error) {
	s := &lifecycle{in: in, opt: in.Options.WithDefaults(), phase: model.PhaseIntake, status: model.StatusRunning, tasks: map[string]*domain.TaskState{}}
	s.version = workflow.GetVersion(ctx, changeBaseline, workflow.DefaultVersion, versionBaseline)
	logger := workflow.GetLogger(ctx)

	if err := workflow.SetQueryHandler(ctx, model.QueryDescribe, func() (model.DescribeState, error) { return s.describe(), nil }); err != nil {
		return s.result(), err
	}
	if err := workflow.SetQueryHandler(ctx, model.QueryLeases, func() ([]model.LeaseView, error) { return s.leaseViews(), nil }); err != nil {
		return s.result(), err
	}

	root := ctx
	runCtx, cancel := workflow.WithCancel(ctx)
	s.cancelFn = cancel
	s.listen(root)
	if s.delegV = workflow.GetVersion(root, changeDelegation, workflow.DefaultVersion, versionDelegation); s.delegV >= versionDelegation {
		if err := s.startDelegation(root); err != nil {
			return s.result(), err
		}
	}

	if in.Scope.TenantID == "" || in.WorkItemID == "" || in.Title == "" {
		s.status, s.reason = model.StatusFailed, "tenant_id, work_item_id and title are required"
		return s.result(), temporal.NewNonRetryableApplicationError(s.reason, "ERROR_CODE_BAD_INPUT", nil)
	}

	err := s.run(runCtx)
	s.cleanup = workflow.GetVersion(root, changeTerminalCleanup, workflow.DefaultVersion, versionTerminalCleanup)
	switch {
	case err == nil:
	case s.cancelRequested || temporal.IsCanceledError(err) || runCtx.Err() != nil:
		reason := s.cancelReason
		if reason == "" {
			reason = "workflow cancellation requested"
		}
		s.compensate(root, model.StatusCancelled, reason)
	default:
		if t, ok := asTerminal(err); ok {
			s.finish(root, t)
		} else {
			logger.Error("work item lifecycle failed", "error", err)
			s.finish(root, &terminal{status: model.StatusFailed, reason: err.Error()})
		}
	}
	s.consolidateTerminal(root)
	return s.result(), nil
}

// wil-terminal-consolidate (SDLC "continuous improvement" loop): memory consolidation used to run only after Done, so
// lessons from failed / cancelled / rolled-back / changes-requested items that executed work were never consolidated.
// Now every non-Done outcome with executed tasks consolidates too (best effort, disconnected context).
const (
	changeTerminalConsolidate  = "wil-terminal-consolidate"
	versionTerminalConsolidate = workflow.Version(1)
)

func (s *lifecycle) consolidateTerminal(root workflow.Context) {
	if s.status == model.StatusDone || len(s.tasks) == 0 {
		return
	}
	if workflow.GetVersion(root, changeTerminalConsolidate, workflow.DefaultVersion, versionTerminalConsolidate) < versionTerminalConsolidate {
		return
	}
	dctx, _ := workflow.NewDisconnectedContext(root)
	var cons model.ConsolidateOut
	if err := workflow.ExecuteActivity(bestEffortCtx(dctx), a.Consolidate, model.ConsolidateIn{Scope: s.in.Scope, Mode: "incremental"}).Get(dctx, &cons); err != nil {
		workflow.GetLogger(dctx).Warn("memory consolidation failed (best effort)", "error", err)
		return
	}
	s.emit(dctx, "memory.consolidated", map[string]any{"outcome": s.status, "consolidation_job": cons.JobID})
}

// listen routes every signal into workflow state from a goroutine bound to the non-cancellable root context.
func (s *lifecycle) listen(root workflow.Context) {
	workflow.Go(root, func(gctx workflow.Context) {
		sel := workflow.NewSelector(gctx)
		for _, name := range model.PublicSignals {
			n := name
			sel.AddReceive(workflow.GetSignalChannel(gctx, n), func(c workflow.ReceiveChannel, _ bool) {
				var p model.SignalPayload
				c.Receive(gctx, &p)
				s.onSignal(n, p)
			})
		}
		sel.AddReceive(workflow.GetSignalChannel(gctx, model.SignalReleaseVerified), func(c workflow.ReceiveChannel, _ bool) {
			var p model.SignalPayload
			c.Receive(gctx, &p)
			s.releaseVerified = append(s.releaseVerified, p)
		})
		sel.AddReceive(workflow.GetSignalChannel(gctx, model.SignalReleaseRolledBack), func(c workflow.ReceiveChannel, _ bool) {
			var p model.SignalPayload
			c.Receive(gctx, &p)
			s.releaseRolledBack = append(s.releaseRolledBack, p)
		})
		sel.AddReceive(workflow.GetSignalChannel(gctx, model.SignalLeaseExpired), func(c workflow.ReceiveChannel, _ bool) {
			var e model.LeaseExpiredSignal
			c.Receive(gctx, &e)
			s.expired = append(s.expired, e)
		})
		for {
			sel.Select(gctx)
		}
	})
}

func (s *lifecycle) run(ctx workflow.Context) error {
	in := s.in
	s.stageV = workflow.GetVersion(ctx, changeStageGates, workflow.DefaultVersion, versionStageGates)
	if s.version >= versionBaseline {
		s.emit(ctx, "work_item.orchestration_started", map[string]any{"workflow_version": int(s.version)})
	}

	// ---- Intake: risk tier (Decision Plane) + autonomy cap (code).
	var risk model.RiskOut
	if err := workflow.ExecuteActivity(aiCtx(ctx), a.AssessRisk, model.AssessRiskIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Title: in.Title, Description: in.Description, TouchedPaths: in.TouchedPaths}).Get(ctx, &risk); err != nil {
		return err
	}
	s.tier, s.autonomy = risk.Tier, risk.Autonomy
	s.emit(ctx, "risk.assessed", map[string]any{"tier": string(risk.Tier), "autonomy": string(risk.Autonomy), "decided_by": risk.DecidedBy, "reasons": risk.Reasons})
	rework := in.Rework != nil
	if rework {
		if err := s.startRework(ctx); err != nil {
			return err
		}
	} else {
		if err := s.transitionWI(ctx, "discovery", "triaged"); err != nil {
			return err
		}
		s.phase = model.PhaseDiscovery
		if err := s.discover(ctx); err != nil { // discovery brief; G0 sign-off from T3 (wil-discovery-signoff)
			return err
		}
		if err := s.transitionWI(ctx, "clarifying", s.discoveryTransitionReason()); err != nil {
			return err
		}
	}

	// ---- Discovery & clarification → spec (G1) → human spec approval.
	if err := s.specify(ctx); err != nil {
		return err
	}
	if !rework {
		if err := s.transitionWI(ctx, "specified", "g1_passed"); err != nil {
			return err
		}
	}

	// ---- Plan (contract-first, consensus T3+) → seal in platform → plan approval.
	if err := s.planWork(ctx); err != nil {
		return err
	}
	if !rework { // a rework run plans and executes while the work item stays in_progress
		if err := s.transitionWI(ctx, "planned", "plan_approved"); err != nil {
			return err
		}
		if err := s.transitionWI(ctx, "in_progress", "execution_started"); err != nil {
			return err
		}
	}

	// ---- Execution: LangGraph feature graph; orchestrator owns leases + completion.
	s.phase = model.PhaseInProgress
	s.replanV = workflow.GetVersion(ctx, changeReplan, workflow.DefaultVersion, versionReplan)
	execute := func() error {
		s.phase = model.PhaseInProgress
		if err := s.executeWithReplan(ctx); err != nil {
			return err
		}
		if workflow.GetVersion(ctx, changePublishResult, workflow.DefaultVersion, versionPublishResult) >= versionPublishResult {
			if workflow.GetVersion(ctx, changePublishBlocking, workflow.DefaultVersion, versionPublishBlocking) >= versionPublishBlocking {
				if err := s.publishResultRequired(ctx); err != nil {
					return err
				}
			} else {
				s.publishResult(ctx)
			}
			if workflow.GetVersion(ctx, changePullRequest, workflow.DefaultVersion, versionPullRequest) >= versionPullRequest {
				s.openPullRequest(ctx)
			}
		}
		return nil
	}
	// build = execution + the stage-5 development review (wil-stage-gates): a change request re-plans with the
	// requester's feedback and builds again until the requester approves.
	build := func() error {
		for {
			if err := execute(); err != nil {
				return err
			}
			// wil-preview-gate: the result must build and run in the preview sandbox before the requester reviews it
			if rp, err := s.previewGate(ctx); err != nil {
				return err
			} else if rp != nil {
				if err := s.replan(ctx, rp); err != nil {
					return err
				}
				continue
			}
			rp, err := s.developmentReview(ctx)
			if err != nil || rp == nil {
				return err
			}
			if err := s.replan(ctx, rp); err != nil {
				return err
			}
		}
	}
	if err := build(); err != nil {
		return err
	}

	// ---- Verification (QA sign-off GQ, wil-qa-signoff) → release approval (a change request at stage 7 re-plans,
	// re-builds and re-tests before the requester is asked again).
	for {
		if err := s.verify(ctx, build); err != nil {
			return err
		}
		rp, err := s.releaseApproval(ctx)
		if err != nil {
			return err
		}
		if rp == nil {
			break
		}
		if err := s.replan(ctx, rp); err != nil {
			return err
		}
		if err := build(); err != nil {
			return err
		}
	}
	if workflow.GetVersion(ctx, changeMergeResult, workflow.DefaultVersion, versionMergeResult) >= versionMergeResult {
		if err := s.mergeResult(ctx); err != nil {
			return err
		}
	}

	// ---- Releasing: G5/G6 release verification → done.
	s.phase = model.PhaseReleasing
	if err := s.transitionWI(ctx, "releasing", "approved"); err != nil {
		return err
	}
	var rel domain.GateSummary
	if err := workflow.ExecuteActivity(platformCtx(ctx), a.EvaluateGates, model.GatesIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Tier: s.tier, Gates: domain.ReleaseGates(s.tier)}).Get(ctx, &rel); err != nil {
		return err
	}
	if v := workflow.GetVersion(ctx, changeAwaitRelease, workflow.DefaultVersion, versionAwaitRelease); v >= versionAwaitRelease && !domain.EvaluateGates(rel).Passed && domain.ReleaseNeedsDeployment(s.tier) {
		if err := s.awaitReleaseVerified(ctx, &rel); err != nil {
			return err
		}
	}
	if ev := domain.EvaluateGates(rel); !ev.Passed {
		if workflow.GetVersion(ctx, changeReleasePending, workflow.DefaultVersion, versionReleasePending) >= versionReleasePending {
			return s.releaseNotVerified(ctx, rel, ev)
		}
		_ = s.transitionWI(ctx, "rolled_back", "rollback")
		s.emit(ctx, "work_item.rolled_back", map[string]any{"gates": rel.Results, "summary": ev.FailureSummary()})
		return stop(model.StatusRolledBack, "release verification failed (%s)", ev.FailureSummary())
	}
	s.relHash = rel.SummaryHash
	if err := s.transitionWI(ctx, "done", "g6_passed"); err != nil {
		return err
	}
	s.phase, s.status = model.PhaseDone, model.StatusDone

	// ---- Memory consolidation (best effort) + events.
	var cons model.ConsolidateOut
	if err := workflow.ExecuteActivity(bestEffortCtx(ctx), a.Consolidate, model.ConsolidateIn{Scope: in.Scope, Mode: "incremental"}).Get(ctx, &cons); err != nil {
		workflow.GetLogger(ctx).Warn("memory consolidation failed (best effort)", "error", err)
	}
	done := map[string]any{"tier": string(s.tier), "release_gate_summary_hash": rel.SummaryHash, "plan_hash": s.plan.PlanHash, "consolidation_job": cons.JobID}
	if m := s.mergedSummary(); m != nil {
		done["merged"] = m
	}
	s.emit(ctx, "work_item.done", done)
	return nil
}

// ======================================================================== specification

func (s *lifecycle) specify(ctx workflow.Context) error {
	in := s.in
	prof := domain.Profile(s.tier)
	for attempt := 1; ; attempt++ {
		if err := s.clarify(ctx); err != nil {
			return err
		}
		s.phase = model.PhaseSpecifying
		var spec model.Spec
		specID := "SPEC-" + in.WorkItemID
		s.specVer++
		if err := workflow.ExecuteActivity(aiCtx(ctx), a.DraftSpec, model.DraftSpecIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Request: s.request(), Answered: s.answered, Tier: s.tier, SpecID: specID, Version: s.specVer}).Get(ctx, &spec); err != nil {
			return err
		}
		var replay model.ReplayOut
		if err := workflow.ExecuteActivity(aiCtx(ctx), a.ReplaySpec, model.ReplayIn{Scope: in.Scope, Spec: spec}).Get(ctx, &replay); err != nil {
			return err
		}
		var g1 domain.GateSummary
		if err := workflow.ExecuteActivity(platformCtx(ctx), a.EvaluateSpecGate, model.SpecGateIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Tier: s.tier, Spec: spec, Replay: replay, Ambiguity: s.ambiguity}).Get(ctx, &g1); err != nil {
			return err
		}
		s.spec = spec
		blocking := spec.BlockingOpenQuestions()
		ev := domain.EvaluateGates(g1)
		g1Passed := replay.Score >= domain.SpecReplayThreshold && len(blocking) == 0 && ev.Passed
		s.recordSpecDeliverable(ctx, deliverableDraft, replay, g1Passed) // every drafted version, every tier (wil-deliverables)
		if !g1Passed {
			s.emit(ctx, "spec.g1_failed", map[string]any{"replay_score": replay.Score, "gaps": replay.Gaps, "blocking_open_questions": len(blocking), "gates": ev})
			if attempt >= s.opt.MaxSpecAttempts {
				reason := fmt.Sprintf("G1 Spec Ready failed %d time(s)", attempt)
				if retry, err := s.escalateAndWait(ctx, reason, map[string]any{"gaps": replay.Gaps, "gates": ev}); err != nil {
					return err
				} else if retry {
					attempt = 0 // one more full round: the gaps below become blocking questions
				} else {
					_ = s.transitionWI(ctx, "rejected", "rejected")
					return stop(model.StatusRejected, "G1 Spec Ready not reached after %d attempt(s): replay %.2f, %s", attempt, replay.Score, ev.FailureSummary())
				}
			}
			// Gaps and blocking open questions become blocking clarification questions for humans.
			for i, g := range replay.Gaps {
				s.gapQs = append(s.gapQs, model.Question{QuestionID: fmt.Sprintf("g1-%d-gap-%d", attempt, i+1), Text: g, Blocking: true, Dimension: "replay_gap"})
			}
			s.gapQs = append(s.gapQs, blocking...)
			continue
		}
		if !prof.HumanSpecApproval && !s.stageGates() {
			s.emit(ctx, "approval.decided", map[string]any{"action": "spec", "decision": "approved", "decided_by": "rule", "reason": fmt.Sprintf("%s does not require human spec approval", s.tier)})
			s.recordSpecDeliverable(ctx, deliverableApproved, replay, g1Passed)
			return nil
		}
		s.phase = model.PhaseAwaitSpecApproval
		pkg := map[string]any{
			"spec_id": spec.SpecID, "spec_version": spec.Version, "goal": spec.Goal, "acceptance": spec.Acceptance, "non_goals": spec.NonGoals,
			// the approver sees the whole spec, not only goal + ACs (behaviours, business rules, constraints / NFRs, open questions)
			"behaviors": spec.Behaviors, "rules": spec.Rules, "constraints": spec.Constraints, "open_questions": spec.OpenQuestions,
			"replay_score": replay.Score, "g1_summary_hash": g1.SummaryHash, "tier": string(s.tier),
		}
		if len(spec.Requirements) > 0 { // typed BR/FR/NFR requirements (absent in specs drafted before they existed)
			pkg["requirements"] = spec.Requirements
		}
		inbox, err := s.requestApproval(ctx, "spec:"+in.WorkItemID, "SE0", "", s.stagePackage(1, pkg))
		if err != nil {
			return err
		}
		s.recordSpecDeliverable(ctx, deliverableInReview, replay, g1Passed)
		p, err := s.awaitDecision(ctx, model.SignalSpecApproved, inbox, "spec approval")
		if err != nil {
			return err
		}
		if d := p.Decision(); d == "approved" || (d == "" && !s.stageGates()) {
			s.emit(ctx, "spec.approved", map[string]any{"spec_id": spec.SpecID, "spec_version": spec.Version, "by": p.Actor})
			s.recordSpecDeliverable(ctx, deliverableApproved, replay, g1Passed)
			return nil
		}
		s.emit(ctx, "spec.changes_requested", map[string]any{"spec_id": spec.SpecID, "spec_version": spec.Version, "by": p.Actor, "comment": p.Str("comment")})
		if s.stageGates() { // the requester's change request: revise and ask again until approved
			fb := s.changeRequest(ctx, 1, p)
			s.answered = append(s.answered, model.QA{QuestionID: fmt.Sprintf("spec-review-%d", s.stageRound[1]), Question: "Requirements review feedback", Answer: fb})
			s.phase = model.PhaseClarifying
			attempt = 0
			continue
		}
		if attempt >= s.opt.MaxSpecAttempts {
			_ = s.transitionWI(ctx, "rejected", "rejected")
			return stop(model.StatusRejected, "spec rejected by %s: %s", p.Actor, p.Str("comment"))
		}
		s.answered = append(s.answered, model.QA{QuestionID: fmt.Sprintf("spec-review-%d", attempt), Question: "Spec review feedback", Answer: p.Str("comment")})
		s.phase = model.PhaseClarifying
	}
}

func (s *lifecycle) request() string {
	if s.in.Description == "" {
		return s.in.Title
	}
	return s.in.Title + "\n\n" + s.in.Description
}

// clarify loops Clarify → inbox questions → answers until ambiguity ≤ the tier threshold and nothing blocks.
func (s *lifecycle) clarify(ctx workflow.Context) error {
	in := s.in
	s.phase = model.PhaseClarifying
	for {
		if s.rounds >= s.opt.MaxClarifyRounds {
			reason := fmt.Sprintf("clarification did not converge after %d rounds (ambiguity %.2f > %.2f)", s.rounds, s.ambiguity, s.threshold)
			retry, err := s.escalateAndWait(ctx, reason, nil)
			if err != nil {
				return err
			}
			if !retry {
				_ = s.transitionWI(ctx, "rejected", "rejected")
				return stop(model.StatusRejected, "clarification did not converge after %d rounds", s.rounds)
			}
			s.rounds = 0 // the human chose to keep clarifying
		}
		s.rounds++
		var out model.ClarifyOut
		if err := workflow.ExecuteActivity(aiCtx(ctx), a.Clarify, model.ClarifyIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Request: s.request(), Answered: s.answered, Tier: s.tier}).Get(ctx, &out); err != nil {
			return err
		}
		s.ambiguity = out.Ambiguity
		s.threshold = domain.AmbiguityThreshold(s.tier, out.Threshold)
		qs := append(append([]model.Question{}, s.gapQs...), out.Questions...)
		s.gapQs = nil
		blocking := 0
		for _, q := range qs {
			if q.Blocking {
				blocking++
			}
		}
		s.emit(ctx, "clarification.round", map[string]any{"round": s.rounds, "ambiguity": out.Ambiguity, "threshold": s.threshold, "questions": len(qs), "blocking": blocking})
		if s.ambiguity <= s.threshold && blocking == 0 {
			return nil
		}
		if len(qs) == 0 {
			qs = []model.Question{{QuestionID: fmt.Sprintf("clarify-%d", s.rounds), Blocking: true, Dimension: "ambiguity",
				Text: fmt.Sprintf("The request is still ambiguous (score %.2f > %.2f for %s). Please add the missing detail.", s.ambiguity, s.threshold, s.tier)}}
		}
		if workflow.GetVersion(ctx, changeQuestionCarryover, workflow.DefaultVersion, versionQuestionCarryover) >= versionQuestionCarryover {
			var rest []model.Question
			qs, rest = splitQuestions(qs, domain.MaxQuestionsPerRound)
			for _, q := range rest {
				if q.Blocking {
					s.gapQs = append(s.gapQs, q) // asked next round (the AI re-proposes non-blocking ones if still relevant)
				}
			}
		} else {
			qs = capQuestions(qs, domain.MaxQuestionsPerRound)
		}
		var asked []model.AskedQuestion
		if err := workflow.ExecuteActivity(platformCtx(ctx), a.AskQuestions, model.AskIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Questions: qs, SLAMinutes: domain.Profile(s.tier).InboxSLAMinutes}).Get(ctx, &asked); err != nil {
			return err
		}
		open := s.registerQuestions(asked, "")
		if err := s.waitAnswers(ctx, open, in.WorkItemID, "clarification"); err != nil {
			return err
		}
		for _, q := range open {
			if q.Answered {
				s.answered = append(s.answered, model.QA{QuestionID: q.QuestionID, Question: q.Text, Answer: q.Answer})
			}
		}
	}
}

// capQuestions keeps at most n questions, blocking ones first, stable otherwise.
func capQuestions(qs []model.Question, n int) []model.Question {
	var out []model.Question
	for _, pass := range []bool{true, false} {
		for _, q := range qs {
			if q.Blocking == pass && len(out) < n {
				out = append(out, q)
			}
		}
	}
	return out
}

// splitQuestions is capQuestions that also returns the questions left out (in their original order).
func splitQuestions(qs []model.Question, n int) (kept, rest []model.Question) {
	kept = capQuestions(qs, n)
	in := map[string]bool{}
	for _, q := range kept {
		in[q.QuestionID] = true
	}
	for _, q := range qs {
		if !in[q.QuestionID] {
			rest = append(rest, q)
		}
	}
	return kept, rest
}

// waitAnswers waits for every question to be answered. On timeout with partial answers it proceeds (the AI rescores);
// with no answer it escalates and waits once more; then fails closed (expired).
func (s *lifecycle) waitAnswers(ctx workflow.Context, qs []*openQuestion, escalateTarget, label string) error {
	all := func() bool {
		for _, q := range qs {
			if !q.Answered {
				return false
			}
		}
		return true
	}
	anyAnswered := func() bool {
		for _, q := range qs {
			if q.Answered {
				return true
			}
		}
		return false
	}
	ok, err := s.await(ctx, []string{model.SignalAnswer}, s.opt.AnswerTimeout, all)
	if err != nil || ok || anyAnswered() {
		return err
	}
	ids := make([]string, 0, len(qs))
	for _, q := range qs {
		ids = append(ids, q.InboxItemID)
	}
	s.escalate(ctx, escalateTarget, fmt.Sprintf("%s questions unanswered after %s", label, s.opt.AnswerTimeout), map[string]any{"inbox_items": ids})
	ok, err = s.await(ctx, []string{model.SignalAnswer}, s.opt.EscalationTimeout, anyAnswered)
	if err != nil {
		return err
	}
	if !ok {
		return stop(model.StatusExpired, "%s questions unanswered after escalation", label)
	}
	return nil
}

// ======================================================================== planning

func (s *lifecycle) planWork(ctx workflow.Context) error {
	in := s.in
	prof := domain.Profile(s.tier)
	for attempt := 1; ; attempt++ {
		s.phase = model.PhasePlanning
		var plan domain.Plan
		if err := workflow.ExecuteActivity(aiCtx(ctx), a.PlanWork, model.PlanWorkIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Spec: s.spec, Tier: s.tier, Notes: s.replanNotes}).Get(ctx, &plan); err != nil {
			return err
		}
		findings := domain.ValidatePlan(plan, s.tier, s.spec.ACIDs())
		// SDLC steps unlock in order (UI/UX after step 3, builders after every design task). Version-gated: work items
		// planned before this check replay their recorded plan decisions unchanged.
		if workflow.GetVersion(ctx, changeStageOrder, workflow.DefaultVersion, 1) >= 1 {
			findings = append(findings, domain.StageOrderFindings(plan)...)
		}
		if len(findings) > 0 {
			s.emit(ctx, "plan.rejected_by_critic", map[string]any{"attempt": attempt, "findings": findings, "plan_hash": plan.PlanHash})
			if attempt >= s.opt.MaxPlanAttempts {
				s.escalate(ctx, in.WorkItemID, "plan failed the deterministic critic", map[string]any{"findings": findings})
				return stop(model.StatusFailed, "plan rejected by critic after %d attempt(s): %v", attempt, findings)
			}
			continue
		}
		var up model.UpsertPlanOut
		if err := workflow.ExecuteActivity(platformCtx(ctx), a.UpsertPlan, model.UpsertPlanIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Tier: s.tier, SpecID: s.spec.SpecID, SpecVer: s.spec.Version, Plan: plan, PlanRound: s.planRound()}).Get(ctx, &up); err != nil {
			return err
		}
		s.plan, s.planID = plan, up.PlanID
		repair := prof.RepairLoops
		if s.opt.RepairLoops > 0 {
			repair = s.opt.RepairLoops
		}
		s.tasks = map[string]*domain.TaskState{}
		for _, t := range plan.Tasks {
			pid := up.TaskIDs[t.ID]
			if pid == "" {
				pid = t.ID
			}
			s.tasks[t.ID] = &domain.TaskState{ID: t.ID, PlatformID: pid, Status: domain.TaskPending, MaxAttempts: repair}
		}
		s.planVer++
		s.recordPlanDeliverable(ctx, deliverableDraft) // every sealed plan, every tier (wil-deliverables)
		if s.carryPlan {
			s.emit(ctx, "approval.decided", map[string]any{"action": "plan", "decision": "approved", "decided_by": "rule", "plan_hash": plan.PlanHash, "reason": "re-plan for the requester's change request: the stage-2 approval carries over"})
			s.recordPlanDeliverable(ctx, deliverableApproved)
			return nil
		}
		if !prof.HumanPlanApproval && !s.stageGates() {
			s.emit(ctx, "approval.decided", map[string]any{"action": "plan", "decision": "approved", "decided_by": "rule", "plan_hash": plan.PlanHash, "reason": fmt.Sprintf("%s plans are auto-approved by policy", s.tier)})
			s.recordPlanDeliverable(ctx, deliverableApproved)
			return nil
		}
		s.phase = model.PhaseAwaitPlanApproval
		inbox, err := s.requestApproval(ctx, "plan:"+in.WorkItemID, plan.MaxSideEffect(), "", s.stagePackage(2, map[string]any{
			"plan_id": up.PlanID, "plan_hash": plan.PlanHash, "tasks": plan.Tasks, "consensus_required": plan.ConsensusRequired, "consensus_notes": plan.ConsensusNotes, "tier": string(s.tier),
			"spec_version": s.spec.Version, "goal": s.spec.Goal, "acceptance": s.spec.Acceptance,
		}))
		if err != nil {
			return err
		}
		s.recordPlanDeliverable(ctx, deliverableInReview)
		p, err := s.awaitDecision(ctx, model.SignalPlanApproved, inbox, "plan approval")
		if err != nil {
			return err
		}
		if d := p.Decision(); d == "approved" || (d == "" && !s.stageGates()) {
			s.emit(ctx, "plan.approved", map[string]any{"plan_hash": plan.PlanHash, "by": p.Actor})
			s.recordPlanDeliverable(ctx, deliverableApproved)
			return nil
		}
		s.emit(ctx, "plan.changes_requested", map[string]any{"plan_hash": plan.PlanHash, "by": p.Actor, "comment": p.Str("comment")})
		if s.stageGates() { // revise the spec (PRD / acceptance criteria) and the plan with the feedback, ask again
			fb := s.changeRequest(ctx, 2, p)
			if err := s.redraftSpec(ctx, fb); err != nil {
				return err
			}
			s.replanNotes = append(s.replanNotes, fmt.Sprintf("stage 2 review round %d | human guidance (%s): %s", s.stageRound[2], p.Actor, fb))
			attempt = 0
			continue
		}
		if attempt >= s.opt.MaxPlanAttempts {
			return stop(model.StatusRejected, "plan rejected by %s: %s", p.Actor, p.Str("comment"))
		}
	}
}

// ======================================================================== release

// awaitReleaseVerified waits (bounded by ReleaseVerifyTimeout) for deployments of a release containing this work
// item; each `release_verified` signal re-evaluates the release gates until they pass. Production evidence (G6) is
// recorded only by a production deployment, so T3+ keep waiting through staging releases.
func (s *lifecycle) awaitReleaseVerified(ctx workflow.Context, rel *domain.GateSummary) error {
	deadline := workflow.Now(ctx).Add(s.opt.ReleaseVerifyTimeout)
	s.emit(ctx, "work_item.awaiting_release", map[string]any{"gates": rel.Results, "timeout": s.opt.ReleaseVerifyTimeout.String()})
	seen := len(s.releaseVerified)
	rolled := len(s.releaseRolledBack)
	pendingV := workflow.GetVersion(ctx, changeReleasePending, workflow.DefaultVersion, versionReleasePending) >= versionReleasePending
	for !domain.EvaluateGates(*rel).Passed {
		remaining := deadline.Sub(workflow.Now(ctx))
		if remaining <= 0 {
			return nil
		}
		ok, err := s.await(ctx, []string{model.SignalReleaseVerified}, remaining, func() bool {
			return len(s.releaseVerified) > seen || (pendingV && len(s.releaseRolledBack) > rolled)
		})
		if err != nil {
			return err
		}
		if !ok {
			return nil
		}
		if pendingV && len(s.releaseRolledBack) > rolled {
			return nil // a deployment containing this item was rolled back: releaseNotVerified settles it
		}
		p := s.releaseVerified[len(s.releaseVerified)-1]
		seen = len(s.releaseVerified)
		var next domain.GateSummary
		if err := workflow.ExecuteActivity(platformCtx(ctx), a.EvaluateGates, model.GatesIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, Tier: s.tier, Gates: domain.ReleaseGates(s.tier)}).Get(ctx, &next); err != nil {
			return err
		}
		*rel = next
		s.emit(ctx, "work_item.release_verified", map[string]any{"release_id": p.Str("release_id"), "deployment_id": p.Str("deployment_id"), "environment_id": p.Str("environment_id"), "passed": domain.EvaluateGates(*rel).Passed})
	}
	return nil
}

// releaseNotVerified settles a work item whose release gates did not pass (wil-release-pending): a real rollback of a
// deployment containing it → rolled_back (rework possible); otherwise nothing was rolled back — the item stays
// `releasing` (a later verified deployment finalizes it) and a human is paged.
func (s *lifecycle) releaseNotVerified(ctx workflow.Context, rel domain.GateSummary, ev domain.GateEvaluation) error {
	if n := len(s.releaseRolledBack); n > 0 {
		p := s.releaseRolledBack[n-1]
		note := fmt.Sprintf("release %s deployment %s rolled back: %s", p.Str("release_id"), p.Str("deployment_id"), p.Str("reason"))
		_ = s.transitionWI(ctx, "rolled_back", "rollback")
		s.emit(ctx, "work_item.rolled_back", map[string]any{"gates": rel.Results, "summary": ev.FailureSummary(), "release_id": p.Str("release_id"), "deployment_id": p.Str("deployment_id"), "reason": p.Str("reason")})
		return stop(model.StatusRolledBack, "%s", note)
	}
	reason := fmt.Sprintf("release gates not passed (%s): no verified deployment within %s", ev.FailureSummary(), s.opt.ReleaseVerifyTimeout)
	if !domain.ReleaseNeedsDeployment(s.tier) {
		reason = fmt.Sprintf("pre-production release gates not passed (%s)", ev.FailureSummary())
	}
	s.escalate(ctx, s.in.WorkItemID, reason, map[string]any{"gates": rel.Results, "work_item_status": "releasing"})
	s.emit(ctx, "work_item.release_pending", map[string]any{"gates": rel.Results, "summary": ev.FailureSummary()})
	return stop(model.StatusReleasePending, "%s", reason)
}

func (s *lifecycle) releaseApproval(ctx workflow.Context) (*replanRequest, error) {
	maxSE := s.plan.MaxSideEffect()
	if !domain.ReleaseNeedsHumanApproval(s.tier, maxSE) && !s.stageGates() {
		s.emit(ctx, "approval.decided", map[string]any{"action": "release", "decision": "approved", "decided_by": "rule", "reason": fmt.Sprintf("%s at %s for %s does not require human approval", maxSE, s.autonomy, s.tier)})
		return nil, nil
	}
	s.phase = model.PhaseAwaitReleaseApproval
	var tasks []map[string]any
	for _, id := range s.plan.TaskIDs() {
		t := s.tasks[id]
		tasks = append(tasks, map[string]any{"task_id": t.PlatformID, "status": string(t.Status), "gate_summary_hash": t.GateSummary})
	}
	inbox, err := s.requestApproval(ctx, "release:"+s.in.WorkItemID, maxSE, "", s.stagePackage(7, map[string]any{
		"tier": string(s.tier), "side_effect_class": string(maxSE), "plan_hash": s.plan.PlanHash, "tasks": tasks,
		"two_person_rule": domain.SideEffectRank(maxSE) >= 4, "result": s.resultSummary(),
	}))
	if err != nil {
		return nil, err
	}
	p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "release approval")
	if err != nil {
		return nil, err
	}
	if p.Decision() != "approved" && s.stageGates() { // re-plan with the feedback, re-build, re-test, ask again
		if err := s.transitionWI(ctx, "in_progress", "changes_requested"); err != nil {
			return nil, err
		}
		return stageReplan(7, p.Actor, s.changeRequest(ctx, 7, p)), nil
	}
	if p.Decision() != "approved" {
		_ = s.transitionWI(ctx, "in_progress", "changes_requested")
		s.emit(ctx, "release.changes_requested", map[string]any{"by": p.Actor, "comment": p.Str("comment")})
		return nil, stop(model.StatusChangesRequested, "release not approved by %s: %s", p.Actor, p.Str("comment"))
	}
	s.emit(ctx, "approval.decided", map[string]any{"action": "release", "decision": "approved", "decided_by": "human", "by": p.Actor, "inbox_item_id": inbox})
	return nil, nil
}

// ======================================================================== shared helpers

// await blocks until cond holds, the timeout fires (ok=false) or the context is cancelled (err).
// From wil-wait-lease-renewal on, the leases the workflow holds are renewed every TTL/3 while it waits (a human /
// autopilot decision during execution would otherwise outlive every lease: renewals only ran inside AwaitGraph).
func (s *lifecycle) await(ctx workflow.Context, signals []string, timeout time.Duration, cond func() bool) (bool, error) {
	s.pending = signals
	defer func() { s.pending = nil }()
	if s.renewV < versionWaitLeaseRenewal {
		return workflow.AwaitWithTimeout(ctx, timeout, cond)
	}
	every := time.Duration(s.opt.LeaseTTLSeconds) * time.Second / 3
	if every <= 0 {
		every = 30 * time.Second
	}
	deadline := workflow.Now(ctx).Add(timeout)
	for {
		remaining := deadline.Sub(workflow.Now(ctx))
		if remaining <= 0 {
			return cond(), nil
		}
		if len(s.waitRenewals()) == 0 {
			return workflow.AwaitWithTimeout(ctx, remaining, cond)
		}
		step := every
		if remaining < step {
			step = remaining
		}
		ok, err := workflow.AwaitWithTimeout(ctx, step, cond)
		if err != nil || ok {
			return ok, err
		}
		s.renewHeldLeases(ctx)
	}
}

// renewHeldLeases renews every lease the workflow holds (ClaimTask by the same holder, like AwaitGraph). A refused
// renewal, or one that comes back with another token, means the lease is lost: it is queued like a `lease_expired`
// signal, so the next processExpiredLeases moves the task to recovering and a NEW token is issued. Best effort: an
// activity error keeps the lease as is (the platform reaper / LeaseRecovery still catch a real expiry).
func (s *lifecycle) renewHeldLeases(ctx workflow.Context) {
	for _, r := range s.waitRenewals() {
		t := s.byPlatformID(r.TaskID)
		if t == nil {
			continue
		}
		var l model.Lease
		if err := workflow.ExecuteActivity(platformCtx(ctx), a.ClaimTask, model.ClaimIn{TenantID: s.in.Scope.TenantID, TaskID: r.TaskID, Holder: r.Holder, TTLSec: r.TTLSec}).Get(ctx, &l); err != nil {
			workflow.GetLogger(ctx).Warn("lease renewal during wait failed", "task", t.ID, "error", err)
			continue
		}
		if !l.Granted || l.FencingToken != r.FencingToken {
			s.expired = append(s.expired, model.LeaseExpiredSignal{TaskID: t.ID, FencingToken: r.FencingToken})
			continue
		}
		t.LeaseExpiresAt = l.ExpiresAt
	}
}

// awaitDecision waits for an approval-like signal for the inbox item. Timeout → escalation inbox item → wait again →
// expired (fail closed: an approval is never assumed).
func (s *lifecycle) awaitDecision(ctx workflow.Context, signal, inboxID, label string) (model.SignalPayload, error) {
	ids := []string{inboxID}
	match := func() bool { return s.findSignal(signal, ids...) != nil }
	ok, err := s.await(ctx, []string{signal}, s.opt.ApprovalTimeout, match)
	if err != nil {
		return model.SignalPayload{}, err
	}
	if !ok {
		esc := s.escalate(ctx, s.in.WorkItemID, fmt.Sprintf("%s timed out after %s (inbox %s)", label, s.opt.ApprovalTimeout, inboxID), map[string]any{"inbox_item_id": inboxID, "signal": signal})
		ids = append(ids, esc)
		ok, err = s.await(ctx, []string{signal}, s.opt.EscalationTimeout, match)
		if err != nil {
			return model.SignalPayload{}, err
		}
		if !ok {
			return model.SignalPayload{}, stop(model.StatusExpired, "%s expired after escalation", label)
		}
	}
	b := s.findSignal(signal, ids...)
	b.Consumed = true
	for _, id := range ids {
		s.closeInbox(id)
	}
	return b.P, nil
}

func (s *lifecycle) requestApproval(ctx workflow.Context, action string, se domain.SideEffect, taskID string, pkg map[string]any) (string, error) {
	var inbox string
	err := workflow.ExecuteActivity(platformCtx(ctx), a.RequestApproval, model.ApprovalIn{
		Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, TaskID: taskID, Action: action, SideEffect: se, Package: pkg, SLAMinutes: domain.Profile(s.tier).InboxSLAMinutes,
	}).Get(ctx, &inbox)
	if err == nil {
		s.openInbox = append(s.openInbox, inbox)
	}
	return inbox, err
}

// escalateAndWait escalates a spec-phase dead end (G1 not reached / clarification not converging) and, from
// wil-spec-escalation-wait on, waits for the human's Retry / Cancel decision. true = retry. Older histories keep the
// previous behaviour (escalate, then reject at once) for deterministic replay.
func (s *lifecycle) escalateAndWait(ctx workflow.Context, reason string, diagnosis map[string]any) (bool, error) {
	if workflow.GetVersion(ctx, changeSpecEscalationWait, workflow.DefaultVersion, versionSpecEscalationWait) < versionSpecEscalationWait {
		s.escalate(ctx, s.in.WorkItemID, reason, diagnosis)
		return false, nil
	}
	diag := map[string]any{"options": []string{"retry", "cancel"}, "recommended": "retry"}
	for k, v := range diagnosis {
		diag[k] = v
	}
	inbox := s.escalate(ctx, s.in.WorkItemID, reason, diag)
	if inbox == "" {
		return false, nil // escalation could not be created: nobody could decide, keep the old outcome
	}
	p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "spec escalation")
	if err != nil {
		return false, err
	}
	d := p.Decision()
	s.emit(ctx, "spec.escalation_decided", map[string]any{"reason": reason, "decision": d, "by": p.Actor})
	return d == "retry" || d == "approved", nil
}

// escalate creates an escalation inbox item (best effort: the lifecycle keeps its own timeouts either way).
func (s *lifecycle) escalate(ctx workflow.Context, target, reason string, diagnosis map[string]any) string {
	var id string
	if err := workflow.ExecuteActivity(bestEffortCtx(ctx), a.Escalate, model.EscalateIn{Scope: s.in.Scope, TaskID: target, Reason: reason, Diagnosis: diagnosis}).Get(ctx, &id); err != nil {
		workflow.GetLogger(ctx).Warn("escalation failed", "error", err)
		return ""
	}
	s.openInbox = append(s.openInbox, id)
	s.emit(ctx, "work_item.escalated", map[string]any{"target": target, "reason": reason, "inbox_item_id": id})
	return id
}

func (s *lifecycle) transitionWI(ctx workflow.Context, to, reason string) error {
	err := workflow.ExecuteActivity(platformCtx(ctx), a.TransitionWorkItem, model.WorkItemTransitionIn{TenantID: s.in.Scope.TenantID, WorkItemID: s.in.WorkItemID, To: to, Reason: reason}).Get(ctx, nil)
	if err == nil {
		s.wiStatus = to
	}
	return err
}

func (s *lifecycle) transitionTask(ctx workflow.Context, t *domain.TaskState, to domain.TaskStatus, reason string, gateHash string) error {
	return workflow.ExecuteActivity(platformCtx(ctx), a.TransitionTask, model.TaskTransitionIn{
		TenantID: s.in.Scope.TenantID, TaskID: t.PlatformID, To: string(to), Reason: reason, FencingToken: t.FencingToken, GateSummaryHash: gateHash,
	}).Get(ctx, nil)
}

// emit appends a domain event (best effort; idempotency key derived from workflow id + event type + sequence).
func (s *lifecycle) emit(ctx workflow.Context, typ string, payload map[string]any) {
	info := workflow.GetInfo(ctx)
	s.seq++
	key := fmt.Sprintf("%s:%s:%d", info.WorkflowExecution.ID, typ, s.seq)
	err := workflow.ExecuteActivity(bestEffortCtx(ctx), a.EmitEvent, model.EventIn{
		TenantID: s.in.Scope.TenantID, ProjectID: s.in.Scope.ProjectID, WorkItemID: s.in.WorkItemID, Type: typ, Payload: payload,
		IdempotencyKey: key, CorrelationID: info.WorkflowExecution.ID,
	}).Get(ctx, nil)
	if err != nil {
		workflow.GetLogger(ctx).Warn("event emission failed (best effort)", "type", typ, "error", err)
	}
}

// finish records a terminal outcome; every non-done run releases its held tasks like a cancellation
// (wil-terminal-cleanup; before it only expired/cancelled runs did).
func (s *lifecycle) finish(root workflow.Context, t *terminal) {
	switch t.status {
	case model.StatusExpired, model.StatusCancelled:
		s.compensate(root, t.status, t.reason)
		return
	case model.StatusFailed:
		dctx, _ := workflow.NewDisconnectedContext(root)
		// the lifecycle has ENDED: nothing listens for a decision any more, so the item offers no Retry / Cancel (a
		// "retry" here was a no-op, and the work item was then re-created from step 1). It informs; the work item
		// stays failed. Task-level problems never get here: they stay in their step's repair loop.
		s.escalate(dctx, s.in.WorkItemID, "work item lifecycle failed: "+t.reason, map[string]any{"phase": s.phase,
			"options": []string{"acknowledge"}, "recommended": "acknowledge", "terminal": true,
			"hint": "the lifecycle stopped; the approved spec, plan and completed task results are kept on this work item"})
	}
	if s.cleanup >= versionTerminalCleanup && t.status != model.StatusDone {
		s.compensate(root, t.status, t.reason)
		return
	}
	s.status, s.reason = t.status, t.reason
	dctx, _ := workflow.NewDisconnectedContext(root)
	s.emit(dctx, "work_item."+t.status, map[string]any{"phase": s.phase, "reason": t.reason})
}

// compensate runs on a disconnected context: stop the graph, cancel non-terminal tasks (releasing their leases),
// settle the work item (cancelled / rejected / rolled_back, see terminalWorkItemState), emit the event. Every step
// is best effort and recorded.
func (s *lifecycle) compensate(root workflow.Context, status, reason string) {
	dctx, _ := workflow.NewDisconnectedContext(root)
	prevPhase := s.phase
	s.phase = model.PhaseCompensating
	s.stopExecution(dctx, reason, false)
	to, why := "cancelled", "cancelled"
	if s.cleanup >= versionTerminalCleanup {
		to, why = s.terminalWorkItemState(status)
	} else if prevPhase == model.PhaseClarifying || prevPhase == model.PhaseSpecifying || prevPhase == model.PhaseAwaitSpecApproval {
		if status == model.StatusExpired {
			to, why = "rejected", "rejected"
		}
	}
	// to == "": already terminal on the platform (rejected / rolled_back / …) or deliberately kept (changes_requested)
	if to != "" {
		if err := workflow.ExecuteActivity(bestEffortCtx(dctx), a.TransitionWorkItem, model.WorkItemTransitionIn{TenantID: s.in.Scope.TenantID, WorkItemID: s.in.WorkItemID, To: to, Reason: why}).Get(dctx, nil); err != nil {
			workflow.GetLogger(dctx).Warn("work item terminal transition failed", "to", to, "error", err)
		} else {
			s.wiStatus = to
		}
	}
	s.status, s.reason = status, reason
	s.emit(dctx, "work_item."+status, map[string]any{"phase": prevPhase, "reason": reason})
	s.phase = prevPhase
}

// stopExecution stops the graph thread and cancels the non-terminal tasks (releasing their leases), best effort.
// Pending tasks are only marked cancelled in the mirror unless includePending (re-plan: the work item stays open, so
// the old plan's never-started tasks are cancelled on the platform too).
func (s *lifecycle) stopExecution(ctx workflow.Context, reason string, includePending bool) {
	s.cancelOpenDelegations(ctx, reason)
	if s.threadID != "" {
		_ = workflow.ExecuteActivity(bestEffortCtx(ctx), a.ResumeGraph, model.ResumeGraphIn{TenantID: s.in.Scope.TenantID, ThreadID: s.threadID, Input: map[string]any{"command": "cancel", "reason": reason}}).Get(ctx, nil)
	}
	for _, id := range s.plan.TaskIDs() {
		t := s.tasks[id]
		if t == nil || t.Status.Terminal() || (t.Status == domain.TaskPending && !includePending) {
			if t != nil && t.Status == domain.TaskPending {
				t.Status = domain.TaskCancelled
			}
			continue
		}
		if err := workflow.ExecuteActivity(bestEffortCtx(ctx), a.TransitionTask, model.TaskTransitionIn{TenantID: s.in.Scope.TenantID, TaskID: t.PlatformID, To: string(domain.TaskCancelled), Reason: "cancelled", FencingToken: t.FencingToken}).Get(ctx, nil); err != nil {
			workflow.GetLogger(ctx).Warn("task cancellation failed", "task", t.ID, "error", err)
		}
		t.Status, t.FencingToken = domain.TaskCancelled, 0
	}
}

// terminalWorkItemState picks the platform work-item transition for a non-done terminal status, valid from the
// state the work item is in (platform work/state-machines.ts): `rejected` only exists from `clarifying`, `releasing`
// only leaves to done/rolled_back, every pre-release state can be `cancelled`. "" = no transition.
func (s *lifecycle) terminalWorkItemState(status string) (to, reason string) {
	switch s.wiStatus {
	case "done", "rejected", "cancelled", "rolled_back":
		return "", "" // already settled by the flow that stopped
	case "releasing":
		if status == model.StatusReleasePending {
			return "", "" // nothing was deployed or rolled back: the item stays releasing (wil-release-pending)
		}
		return "rolled_back", "rollback"
	}
	if status == model.StatusChangesRequested {
		// the release reviewer asked for changes: the item stays in_progress (awaiting_approval → in_progress,
		// changes_requested) for rework instead of being cancelled; graph and open tasks are still released
		return "", ""
	}
	if s.wiStatus == "clarifying" && (status == model.StatusExpired || status == model.StatusRejected) {
		return "rejected", "rejected"
	}
	return "cancelled", "cancelled"
}

// ======================================================================== rework

// startRework begins a rework run (model.ReworkInput): the work item is in_progress (release changes requested) or
// rolled_back (rolled_back → in_progress "rework"); the feedback becomes an answered change request, so the spec is
// re-drafted with it (clarification may ask more), then re-planned under a new plan round and executed again.
func (s *lifecycle) startRework(ctx workflow.Context) error {
	rw := s.in.Rework
	s.wiStatus = rw.FromStatus
	if rw.FromStatus == "rolled_back" {
		if err := s.transitionWI(ctx, "in_progress", "rework"); err != nil {
			return err
		}
	}
	s.wiStatus = "in_progress"
	// spec versions of a rework round never collide with earlier runs (spec_replay evidence is keyed by version)
	s.specVer = int32(rw.Round) * 100
	s.answered = append(s.answered, model.QA{QuestionID: fmt.Sprintf("rework-%d", rw.Round),
		Question: fmt.Sprintf("Change request (rework round %d after %s)", rw.Round, rw.FromStatus), Answer: rw.Feedback})
	s.emit(ctx, "work_item.rework_started", map[string]any{"round": rw.Round, "from_status": rw.FromStatus, "requested_by": rw.RequestedBy, "feedback": rw.Feedback})
	return nil
}

// planRound is the platform plan round: rework round × 100 + re-plans of this run (0 = the work item's first plan).
func (s *lifecycle) planRound() int {
	r := s.replans
	if s.in.Rework != nil {
		r += s.in.Rework.Round * 100
	}
	return r
}
