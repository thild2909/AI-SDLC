package workflows

import (
	"fmt"
	"strings"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/workflow"
)

// Discovery (wil-discovery-signoff; SDLC stage 1). Before, `discovery` was a pass-through state (discovery only ran
// hidden inside DraftSpec). Now the lifecycle asks the Intelligence service for the discovery brief (problem, jobs,
// stakeholders, current workflow, data, decisions, success metrics, MoSCoW scope, assumptions) and emits it; from T3
// (tiers whose profile requires G0) a human signs the brief off (`discovery_signoff` approval → gate G0) before
// clarification starts. Changes requested ⇒ the reviewer's comment becomes context and discovery runs again (≤3).
// Below T3 the brief is informational and best effort.
//
// Gate G0 (wil-g0-evaluation; docs/03 §9.1 "G0 = discovery sign-off cho T3/T4"). Each brief of a sign-off round is
// recorded as `discovery_brief` evidence bound to the work item; after the human approves, the platform evaluates G0
// (EvidenceService.EvaluateGates[G0]), which passes only with BOTH a current, ready brief (no open gap on the tier's
// required topics — evidence result `passed`; a brief with gaps is `blocked`, never a pass) AND the approved
// `discovery_signoff` approval, and no blocking unknown (or a valid `waive:G0` approval). The gate result is stored like
// every other gate. G0 not passed ⇒ an escalation (retry / cancel) instead of failing the work item at once: retry
// re-evaluates G0 (a waiver may have been granted meanwhile), else discovery runs again with the gate's blockers and
// the reviewer's comment as context, and the brief is signed off again (bounded by maxDiscoveryRounds). The platform
// guards `discovery → clarifying` with reason `g0_passed` on the stored G0 result.
const (
	changeDiscoverySignoff  = "wil-discovery-signoff"
	versionDiscoverySignoff = workflow.Version(1)
	changeG0Evaluation      = "wil-g0-evaluation"
	versionG0Evaluation     = workflow.Version(1)
	discoverySignoffAction  = "discovery_signoff"
	maxDiscoveryRounds      = 3
)

func (s *lifecycle) needsDiscoverySignoff() bool {
	for _, g := range domain.Profile(s.tier).RequiredGates {
		if g == "G0" {
			return true
		}
	}
	return false
}

// discoveryTransitionReason is the platform reason of `discovery → clarifying`: `g0_passed` once G0 passed in this run
// (wil-g0-evaluation), else the unguarded `discovery_complete` (tiers without G0, older histories).
func (s *lifecycle) discoveryTransitionReason() string {
	if s.g0Passed {
		return "g0_passed"
	}
	return "discovery_complete"
}

func (s *lifecycle) discoverOnce(ctx workflow.Context) (model.DiscoverOut, error) {
	var d model.DiscoverOut
	err := workflow.ExecuteActivity(aiCtx(ctx), a.Discover, model.ClarifyIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, Request: s.request(), Answered: s.answered, Tier: s.tier}).Get(ctx, &d)
	if err == nil {
		s.emit(ctx, "discovery.completed", map[string]any{"ready": d.Ready, "phase": d.Phase, "gaps": d.Gaps, "required_topics": d.RequiredTopics})
		// the full brief is a deliverable at every tier (wil-deliverables): a draft until a T3+ sign-off approves it,
		// accepted by rule below T3 (no G0)
		s.discoveryVer++
		status := deliverableApproved
		if s.needsDiscoverySignoff() {
			status = deliverableDraft
		}
		s.recordBriefDeliverable(ctx, d, status)
	}
	return d, err
}

// recordBrief records the brief of a sign-off round as `discovery_brief` evidence (G0 input). Not best effort: a
// missing record would leave G0 blocked on missing evidence after the human approved.
func (s *lifecycle) recordBrief(ctx workflow.Context, round int, d model.DiscoverOut) error {
	var id string
	return workflow.ExecuteActivity(platformCtx(ctx), a.RecordDiscoveryBrief, model.DiscoveryEvidenceIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, Tier: s.tier, Round: round, Brief: d}).Get(ctx, &id)
}

// evaluateG0 asks the platform for the authoritative G0 verdict (stored as a work-item gate result) and checks it
// independently; detail = the gate's failure summary plus the platform's FAIL/BLOCK reasons.
func (s *lifecycle) evaluateG0(ctx workflow.Context) (domain.GateEvaluation, string, error) {
	var g0 domain.GateSummary
	if err := workflow.ExecuteActivity(platformCtx(ctx), a.EvaluateGates, model.GatesIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, Tier: s.tier, Gates: []string{"G0"}}).Get(ctx, &g0); err != nil {
		return domain.GateEvaluation{}, "", err
	}
	ev := domain.EvaluateGates(g0)
	detail := ev.FailureSummary()
	for _, r := range g0.Results {
		if len(r.Reasons) > 0 {
			detail += " (" + strings.Join(r.Reasons, "; ") + ")"
		}
	}
	return ev, detail, nil
}

func (s *lifecycle) discover(ctx workflow.Context) error {
	if workflow.GetVersion(ctx, changeDiscoverySignoff, workflow.DefaultVersion, versionDiscoverySignoff) < versionDiscoverySignoff {
		return nil
	}
	signoff := s.needsDiscoverySignoff()
	d, err := s.discoverOnce(ctx)
	if err != nil {
		if !signoff {
			workflow.GetLogger(ctx).Warn("discovery unavailable; continuing (no G0 at this tier)", "error", err)
			return nil
		}
		return err
	}
	if !signoff {
		return nil
	}
	g0v := workflow.GetVersion(ctx, changeG0Evaluation, workflow.DefaultVersion, versionG0Evaluation) >= versionG0Evaluation
	for round := 1; ; round++ {
		if g0v {
			if err := s.recordBrief(ctx, round, d); err != nil {
				return err
			}
		}
		s.phase = model.PhaseAwaitDiscoverySignoff
		inbox, err := s.requestApproval(ctx, discoverySignoffAction+":"+s.in.WorkItemID, "SE0", "", map[string]any{
			"tier": string(s.tier), "brief": d.Brief, "ready": d.Ready, "phase": d.Phase, "gaps": d.Gaps, "required_topics": d.RequiredTopics, "round": round,
		})
		if err != nil {
			return err
		}
		s.recordBriefDeliverable(ctx, d, deliverableInReview)
		p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "discovery sign-off")
		if err != nil {
			return err
		}
		s.phase = model.PhaseDiscovery
		s.emit(ctx, "approval.decided", map[string]any{"action": discoverySignoffAction, "decision": p.Decision(), "by": p.Actor, "inbox_item_id": inbox, "round": round})
		if p.Decision() == "approved" {
			ev, detail, err := s.evaluateG0(ctx)
			if err != nil {
				return err
			}
			if ev.Passed {
				s.g0Passed = g0v
				s.recordBriefDeliverable(ctx, d, deliverableApproved)
				return nil
			}
			if !g0v { // histories recorded before wil-g0-evaluation: fail at once
				s.escalate(ctx, s.in.WorkItemID, "G0 (discovery sign-off) not passed after approval: "+ev.FailureSummary(), nil)
				return stop(model.StatusFailed, "G0 not passed after the discovery sign-off: %s", ev.FailureSummary())
			}
			retry, feedback, err := s.escalateG0(ctx, detail, round)
			if err != nil {
				return err
			}
			if !retry {
				return stop(model.StatusCancelled, "G0 (discovery sign-off) not passed; escalation closed without retry: %s", detail)
			}
			// a waiver (`waive:G0`) may have been approved while the escalation was open
			if again, _, err := s.evaluateG0(ctx); err != nil {
				return err
			} else if again.Passed {
				s.g0Passed = true
				s.recordBriefDeliverable(ctx, d, deliverableApproved)
				return nil
			}
			if round >= maxDiscoveryRounds {
				return stop(model.StatusFailed, "G0 not passed after %d discovery round(s): %s", round, detail)
			}
			s.answered = append(s.answered, model.QA{QuestionID: fmt.Sprintf("discovery-g0-%d", round), Question: "Gate G0 (discovery sign-off) blockers", Answer: feedback})
			if d, err = s.discoverOnce(ctx); err != nil {
				return err
			}
			continue
		}
		switch p.Decision() {
		case "cancel":
			return stop(model.StatusCancelled, "discovery sign-off: cancelled by %s", p.Actor)
		case "rejected":
			return stop(model.StatusChangesRequested, "discovery rejected by %s: %s", p.Actor, p.Str("comment"))
		}
		if round >= maxDiscoveryRounds {
			return stop(model.StatusChangesRequested, "discovery not signed off after %d round(s): %s", round, p.Str("comment"))
		}
		s.answered = append(s.answered, model.QA{QuestionID: fmt.Sprintf("discovery-review-%d", round), Question: "Discovery review feedback", Answer: p.Str("comment")})
		if d, err = s.discoverOnce(ctx); err != nil {
			return err
		}
	}
}

// escalateG0 escalates a G0 that did not pass after the human approved the brief and waits for Retry / Cancel.
// Returns retry and the feedback for the next discovery round (the gate's blockers + the decider's comment). When the
// escalation cannot be created nobody could decide: the work item fails (the pre-wil-g0-evaluation outcome).
func (s *lifecycle) escalateG0(ctx workflow.Context, summary string, round int) (bool, string, error) {
	inbox := s.escalate(ctx, s.in.WorkItemID, "G0 (discovery sign-off) not passed after approval: "+summary, map[string]any{
		"gate": "G0", "round": round, "max_rounds": maxDiscoveryRounds, "options": []string{"retry", "cancel"}, "recommended": "retry",
		"hint": "answer the open discovery gaps in the comment (they become discovery context), or approve a waive:G0 approval",
	})
	if inbox == "" {
		return false, "", stop(model.StatusFailed, "G0 not passed after the discovery sign-off: %s", summary)
	}
	p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "G0 escalation")
	if err != nil {
		return false, "", err
	}
	d := p.Decision()
	s.emit(ctx, "gate.g0_escalation_decided", map[string]any{"decision": d, "by": p.Actor, "round": round, "reasons": summary})
	parts := []string{"G0 not passed: " + summary}
	if c := strings.TrimSpace(p.Str("comment")); c != "" {
		parts = append(parts, "Reviewer: "+c)
	}
	return d == "retry" || d == "approved", strings.Join(parts, "\n"), nil
}
