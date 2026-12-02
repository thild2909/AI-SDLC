package workflows_test

import (
	"testing"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
)

const needsFixT1 = `team-review@1 {"findings":["fe/be path mismatch"],"needs_fix":{"T-1":"call POST /api/orders","T-9":"not a member"},"team":"development"}`

// supervisedPlan: T-1 (developer) → T-sup-development (team supervisor) → T-2 (QA after the reviewed result).
func supervisedPlan(h *harness) {
	h.world.Plan.Tasks = []*aiv1.PlannedTask{
		h.world.Plan.Tasks[0],
		{Id: "T-sup-development", Role: commonv1.AgentRole_AGENT_ROLE_SUPERVISOR, Title: "Development team supervisor", DependsOn: []string{"T-1"},
			SideEffectClass: commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE0, AcceptanceRefs: []string{"AC-01", "AC-02"}},
		{Id: "T-2", Role: commonv1.AgentRole_AGENT_ROLE_QA, Title: "E2E tests", DependsOn: []string{"T-sup-development"},
			SideEffectClass: commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE1, AcceptanceRefs: []string{"AC-02"}, OwnershipPaths: []string{"tests/e2e/**"}},
	}
}

// wil-team-supervisor: the supervisor's review marks T-1 needs_fix ⇒ T-1 goes back to ITS repair loop (completed →
// needs_fix → completed) with the supervisor's guidance, the supervisor re-reviews, then QA runs on the result.
func TestTeamSupervisorRoutesNeedsFixToMemberThenRereviews(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	supervisedPlan(h)
	h.world.TeamReviews = map[string][]string{"T-sup-development": {needsFixT1, ""}}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	_, tasks, _, _ := h.world.Snapshot()
	require.Equal(t, []string{"completed", "needs_fix", "completed"}, tos(transitionsOf(tasks, "task-T-1")))
	sup := transitionsOf(tasks, "task-T-sup-development")
	require.Equal(t, []string{"needs_fix", "completed"}, tos(sup))
	require.Equal(t, "team_review_needs_fix", sup[0].Reason)
	require.Equal(t, "team_review_needs_fix", transitionsOf(tasks, "task-T-1")[1].Reason)
	require.Equal(t, []map[string]any{{"T-1": "call POST /api/orders"}}, h.world.Reopened["T-sup-development"], "only members are reopened")
	require.True(t, h.world.HasEvent("team.review_needs_fix"))
	// QA completes only after the supervisor's final review
	var order []string
	for _, r := range tasks {
		if r.To == "completed" {
			order = append(order, r.TaskID)
		}
	}
	require.Equal(t, []string{"task-T-1", "task-T-1", "task-T-sup-development", "task-T-2"}, order)
}

// The team-review rounds are bounded by the supervisor's repair budget: at the limit the orchestrator escalates and a
// cancel stops the work item.
func TestTeamSupervisorRepairLimitEscalates(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	supervisedPlan(h)
	h.world.TeamReviews = map[string][]string{"T-sup-development": {needsFixT1, needsFixT1, needsFixT1, needsFixT1}}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(5*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "cancel"})
	res := h.run(input(model.Options{RepairLoops: 2}))

	require.Equal(t, model.StatusCancelled, res.Status)
	_, tasks, _, _ := h.world.Snapshot()
	require.Equal(t, []string{"needs_fix", "cancelled"}, tos(transitionsOf(tasks, "task-T-sup-development")))
	require.Len(t, h.world.Reopened["T-sup-development"], 1)
	require.NotNil(t, h.world.InboxByAction("escalation"))
	require.NotContains(t, tos(transitionsOf(tasks, "task-T-2")), "completed")
}
