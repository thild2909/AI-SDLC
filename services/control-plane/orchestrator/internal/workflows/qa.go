package workflows

import (
	"fmt"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/workflow"
)

// QA sign-off of the integrated result (wil-qa-signoff; SDLC stage 6 "Testing & QA"). Before, `verifying` was a
// pass-through (verifying → awaiting_approval right away). Now the platform evaluates the work-item gate GQ
// (evidence/qa-report.ts): every planned task completed with passing gates, the verifier passed on the merged heads
// (regression + integration of the integrated result), every AC proven, no open critical/high bug, and — T2+ — a
// `qa_signoff` approval. When only the sign-off is missing it is requested here (the package carries the QA report
// reasons and the integrated result). Anything else needs a fix: an escalation offers retry | replan | cancel;
// replan moves the item back verifying → in_progress (needs_fix) and re-plans with the QA failures as context.
const (
	changeQASignoff  = "wil-qa-signoff"
	versionQASignoff = workflow.Version(1)
	qaSignoffAction  = "qa_signoff"
	gateQA           = "GQ"
	// wil-qa-pr-wait (SDLC stage 5/7): GQ also requires — for the result pull request — the tier's human PR approvals on
	// its head (T2+) and CI that is not failing (platform qa-report.ts, CI + reviews refreshed by EvaluateGates). When
	// the only blockers are "CI pending" / missing PR approvals (things that resolve by themselves or by a reviewer on
	// GitHub), GQ is re-evaluated every QAPollInterval for at most ApprovalTimeout instead of escalating at once.
	changeQAPRWait  = "wil-qa-pr-wait"
	versionQAPRWait = workflow.Version(1)
)

// Blockers that resolve without a fix (CI running, reviewers yet to approve the PR, GitHub briefly unreachable).
var qaWaitPrefixes = []string{"BLOCK CI pending", "BLOCK CI status unavailable", "BLOCK pull request approvals missing", "BLOCK pull request review status unavailable"}

// qaOnlyWaiting: nothing fails and every blocker is a wait blocker (optionally with the QA sign-off still missing).
func qaOnlyWaiting(reasons []string) bool {
	waiting := 0
	for _, r := range reasons {
		if strings.HasPrefix(r, "FAIL ") {
			return false
		}
		if !strings.HasPrefix(r, "BLOCK ") {
			continue
		}
		matched := false
		for _, p := range qaWaitPrefixes {
			if strings.HasPrefix(r, p) {
				matched = true
				break
			}
		}
		switch {
		case matched:
			waiting++
		case strings.HasPrefix(r, "BLOCK missing approved approval: "+qaSignoffAction):
		default:
			return false
		}
	}
	return waiting > 0
}

// qaReasons: the GQ gate reasons (FAIL … / BLOCK … lines + the report summary line).
func qaReasons(sum domain.GateSummary) []string {
	for _, r := range sum.Results {
		if r.Gate == gateQA {
			return r.Reasons
		}
	}
	return []string{"GQ was not evaluated"}
}

// qaOnlySignoffMissing: nothing fails and the only blocker is the (missing or rejected) QA sign-off approval.
func qaOnlySignoffMissing(reasons []string) bool {
	blockers := 0
	for _, r := range reasons {
		switch {
		case strings.HasPrefix(r, "FAIL "):
			return false
		case strings.HasPrefix(r, "BLOCK missing approved approval: "+qaSignoffAction), strings.HasPrefix(r, "BLOCK QA sign-off rejected"):
			blockers++
		case strings.HasPrefix(r, "BLOCK "):
			return false
		}
	}
	return blockers > 0
}

func qaProblems(reasons []string) []string {
	var out []string
	for _, r := range reasons {
		if strings.HasPrefix(r, "FAIL ") || strings.HasPrefix(r, "BLOCK ") {
			out = append(out, r)
		}
	}
	return out
}

// qaSignoff blocks until GQ passes. A *replanRequest means "go back to in_progress and re-plan".
func (s *lifecycle) qaSignoff(ctx workflow.Context) (*replanRequest, error) {
	asked := false
	prWait := workflow.GetVersion(ctx, changeQAPRWait, workflow.DefaultVersion, versionQAPRWait) >= versionQAPRWait
	var waitUntil time.Time // set while GQ only waits for CI / PR approvals
	for {
		var gq domain.GateSummary
		if err := workflow.ExecuteActivity(platformCtx(ctx), a.EvaluateGates, model.GatesIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, Tier: s.tier, Gates: []string{gateQA}}).Get(ctx, &gq); err != nil {
			return nil, err
		}
		reasons := qaReasons(gq)
		if domain.EvaluateGates(gq).Passed {
			if s.stageGates() && !asked {
				// stage 6 needs the requester's sign-off at every tier, also when GQ does not ask for one
				asked = true
				p, inbox, err := s.askQASignoff(ctx, reasons)
				if err != nil {
					return nil, err
				}
				s.emit(ctx, "approval.decided", map[string]any{"action": qaSignoffAction, "stage": 6, "decision": p.Decision(), "by": p.Actor, "inbox_item_id": inbox})
				if !approvedStrict(p) {
					return stageReplan(6, p.Actor, s.changeRequest(ctx, 6, p)), nil
				}
			}
			s.emit(ctx, "work_item.qa_passed", map[string]any{"reasons": reasons, "summary_hash": gq.SummaryHash})
			return nil, nil
		}
		if prWait && qaOnlyWaiting(reasons) {
			now := workflow.Now(ctx)
			if waitUntil.IsZero() {
				waitUntil = now.Add(s.opt.ApprovalTimeout)
				s.emit(ctx, "work_item.qa_waiting", map[string]any{"reasons": qaProblems(reasons), "until": waitUntil.UTC().Format(time.RFC3339)})
			}
			if now.Before(waitUntil) {
				step := s.qaPollInterval()
				if rem := waitUntil.Sub(now); rem < step {
					step = rem
				}
				if _, err := s.await(ctx, nil, step, func() bool { return false }); err != nil {
					return nil, err
				}
				continue // re-evaluate GQ (the platform refreshes CI + PR reviews)
			}
			// waited ApprovalTimeout: fall through to the escalation below (retry waits again)
		} else {
			waitUntil = time.Time{}
		}
		if !asked && qaOnlySignoffMissing(reasons) {
			asked = true
			p, inbox, err := s.askQASignoff(ctx, reasons)
			if err != nil {
				return nil, err
			}
			s.emit(ctx, "approval.decided", map[string]any{"action": qaSignoffAction, "decision": p.Decision(), "by": p.Actor, "inbox_item_id": inbox})
			if p.Decision() == "approved" {
				continue // re-evaluate GQ with the recorded approval
			}
			if s.stageGates() { // the requester's change request: re-plan with the feedback, re-build, re-test
				return stageReplan(6, p.Actor, s.changeRequest(ctx, 6, p)), nil
			}
			reasons = append(reasons, fmt.Sprintf("BLOCK QA sign-off rejected by %s: %s", p.Actor, p.Str("comment")))
		}
		problems := qaProblems(reasons)
		head := problems
		if len(head) > 3 {
			head = head[:3]
		}
		reason := "QA sign-off not reached: " + strings.Join(head, "; ")
		s.emit(ctx, "work_item.qa_failed", map[string]any{"reasons": reasons})
		recommended := "retry"
		if s.canReplan() {
			recommended = "replan"
		}
		inbox := s.escalate(ctx, s.in.WorkItemID, reason, map[string]any{"options": s.escalationOptions("retry", "cancel"), "recommended": recommended, "qa_report": reasons})
		if inbox == "" {
			return nil, stop(model.StatusFailed, "%s (escalation could not be created)", reason)
		}
		p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "QA escalation")
		if err != nil {
			return nil, err
		}
		if replanDecision(p) && s.canReplan() {
			return &replanRequest{trigger: "qa_failed", reason: strings.Join(problems, "; "), by: p.Actor, guidance: p.Str("comment")}, nil
		}
		if d := p.Decision(); d != "retry" && d != "approved" {
			return nil, stop(model.StatusCancelled, "%s; %s chose %q", reason, p.Actor, d)
		}
		asked = false // retry: re-evaluate (findings dispositioned, checks re-run) and ask for the sign-off again
		waitUntil = time.Time{}
	}
}

// askQASignoff requests the QA sign-off (stage 6) and waits for the decision.
func (s *lifecycle) askQASignoff(ctx workflow.Context, reasons []string) (model.SignalPayload, string, error) {
	s.phase = model.PhaseAwaitQASignoff
	inbox, err := s.requestApproval(ctx, qaSignoffAction+":"+s.in.WorkItemID, "SE0", "", s.stagePackage(6, map[string]any{
		"tier": string(s.tier), "plan_hash": s.plan.PlanHash, "qa_report": reasons, "result": s.resultSummary(),
	}))
	if err != nil {
		return model.SignalPayload{}, "", err
	}
	p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "QA sign-off")
	s.phase = model.PhaseVerifying
	return p, inbox, err
}

func (s *lifecycle) qaPollInterval() time.Duration {
	if s.opt.QAPollInterval > 0 {
		return s.opt.QAPollInterval
	}
	return 5 * time.Minute
}

// verify runs verification until GQ passes; a QA-driven re-plan goes back to execution and publishing.
func (s *lifecycle) verify(ctx workflow.Context, execute func() error) error {
	for {
		s.phase = model.PhaseVerifying
		if err := s.transitionWI(ctx, "verifying", "tasks_completed"); err != nil {
			return err
		}
		if workflow.GetVersion(ctx, changeQASignoff, workflow.DefaultVersion, versionQASignoff) < versionQASignoff {
			return s.transitionWI(ctx, "awaiting_approval", "verification_passed")
		}
		rp, err := s.qaSignoff(ctx)
		if err != nil {
			return err
		}
		if rp == nil {
			return s.transitionWI(ctx, "awaiting_approval", "qa_passed")
		}
		if err := s.transitionWI(ctx, "in_progress", "needs_fix"); err != nil {
			return err
		}
		if err := s.replan(ctx, rp); err != nil {
			return err
		}
		if err := execute(); err != nil {
			return err
		}
	}
}
