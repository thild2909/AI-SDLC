package workflows

import (
	"fmt"
	"strings"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/workflow"
)

// Team supervisors (wil-team-supervisor; docs/modules/agent-organization.md). A supervisor task (role supervisor,
// plan id T-sup-<team>) reviews its team's member tasks together and returns team-review@1. When its gates passed and
// the review marks members needs_fix, the graph exposes them on the node outcome ("team-review@1 {json}") and the
// orchestrator — not the supervisor — routes each one as a needs_fix of THAT member task with the supervisor's guidance:
//
//   - every reopened member: completed → needs_fix (reason team_review_needs_fix), lease re-granted when the graph asks;
//   - the supervisor: verifying → needs_fix; the graph re-runs it once every reopened member passed verification again;
//   - each such round counts against the supervisor's repair budget; at the limit the orchestrator escalates
//     (retry extends the budget, cancel stops, replan re-plans) instead of looping forever.
//
// Old runs never reach the version marker (their plans have no supervisor), so their histories replay unchanged.
const (
	changeTeamSupervisor  = "wil-team-supervisor"
	versionTeamSupervisor = workflow.Version(1)
	teamReviewReason      = "team_review_needs_fix"
)

// teamReview returns the graph verdict for a supervisor whose review reopens members (nil: complete as usual).
func (s *lifecycle) teamReview(ctx workflow.Context, t *domain.TaskState, n model.GraphNode) (map[string]any, error) {
	pt, ok := s.plan.Task(t.ID)
	if !ok || pt.Role != "supervisor" || !strings.HasPrefix(n.Outcome, domain.TeamReviewOutcome) {
		return nil, nil
	}
	if workflow.GetVersion(ctx, changeTeamSupervisor, workflow.DefaultVersion, versionTeamSupervisor) < versionTeamSupervisor {
		return nil, nil
	}
	tr, ok := domain.ParseTeamReview(n.Outcome, pt.DependsOn)
	if !ok {
		return nil, nil
	}
	members := tr.SortedMembers()
	var reopen []string
	for _, id := range members {
		if m := s.tasks[id]; m != nil && m.Status == domain.TaskCompleted {
			reopen = append(reopen, id)
		}
	}
	if len(reopen) == 0 {
		return nil, nil
	}
	parts := make([]string, 0, len(reopen))
	for _, id := range reopen {
		parts = append(parts, fmt.Sprintf("%s: %s", id, tr.NeedsFix[id]))
	}
	summary := fmt.Sprintf("team review (%s) needs fixes: %s", tr.Team, strings.Join(parts, "; "))
	t.Attempt++
	t.LastFailure = summary
	if t.Attempt >= t.MaxAttempts {
		options := s.escalationOptions("retry", "cancel")
		inbox := s.escalate(ctx, t.PlatformID, fmt.Sprintf("team review still requests fixes after %d round(s): %s", t.Attempt, summary), map[string]any{
			"task_id": t.PlatformID, "team": tr.Team, "attempts": t.Attempt, "needs_fix": tr.NeedsFix, "findings": tr.Findings, "options": options, "recommended": "retry",
		})
		if inbox != "" {
			p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "team review escalation "+t.ID)
			if err != nil {
				return nil, err
			}
			if replanDecision(p) && s.canReplan() {
				return nil, &replanRequest{trigger: "human_replan", reason: summary, taskID: t.ID, by: p.Actor, guidance: p.Str("comment")}
			}
			switch p.Decision() {
			case "retry", "approved":
				t.MaxAttempts += domain.Profile(s.tier).RepairLoops
				if s.opt.RepairLoops > 0 {
					t.MaxAttempts = t.Attempt + s.opt.RepairLoops
				}
			default:
				if err := s.transitionTask(ctx, t, domain.TaskCancelled, "cancelled", ""); err != nil {
					return nil, err
				}
				t.Status = domain.TaskCancelled
				s.cancelReason = fmt.Sprintf("team supervisor %s cancelled by %s after escalation", t.ID, p.Actor)
				return nil, stop(model.StatusCancelled, "%s", s.cancelReason)
			}
		} else {
			return nil, nil // the Inbox refused the escalation and the budget is spent: accept the supervisor's result
		}
	}
	guidance := map[string]any{}
	for _, id := range reopen {
		m := s.tasks[id]
		if err := s.transitionTask(ctx, m, domain.TaskNeedsFix, teamReviewReason, ""); err != nil {
			return nil, err
		}
		m.Status, m.FencingToken, m.LeaseExpiresAt, m.LastFailure = domain.TaskNeedsFix, 0, "", tr.NeedsFix[id]
		if m.Attempt >= m.MaxAttempts {
			m.MaxAttempts = m.Attempt + 1 // the supervisor's budget bounds these rounds; never strand a reopened member
		}
		guidance[id] = tr.NeedsFix[id]
		s.emit(ctx, "task.needs_fix", map[string]any{"task_id": m.PlatformID, "attempt": m.Attempt, "max_attempts": m.MaxAttempts, "failure": tr.NeedsFix[id], "by": t.PlatformID})
	}
	if err := s.transitionTask(ctx, t, domain.TaskNeedsFix, teamReviewReason, ""); err != nil {
		return nil, err
	}
	t.Status, t.FencingToken, t.LeaseExpiresAt = domain.TaskNeedsFix, 0, ""
	s.emit(ctx, "team.review_needs_fix", map[string]any{"task_id": t.PlatformID, "team": tr.Team, "members": reopen, "findings": tr.Findings, "attempt": t.Attempt, "max_attempts": t.MaxAttempts})
	return map[string]any{"verdict": "needs_fix", "attempt": t.Attempt, "guidance": summary, "reopen": guidance, "failures": []string{summary}}, nil
}
