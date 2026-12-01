package workflows_test

import (
	"strings"
	"testing"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/fakes"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

const specFailure = "SPEC failure: AC-02 contradicts AC-01 — return to Product Intelligence; no code changes"

// replannedPlan is the default plan with new task ids (suffix) and a new plan hash.
func replannedPlan(tier commonv1.RiskTier, hash, suffix string) *aiv1.WorkPlan {
	p := proto.Clone(fakes.DefaultPlan(tier)).(*aiv1.WorkPlan)
	p.PlanHash = hash
	for _, t := range p.Tasks {
		t.Id += suffix
		for i := range t.DependsOn {
			t.DependsOn[i] += suffix
		}
	}
	return p
}

func replanContext(r *aiv1.PlanWorkRequest) []string {
	var out []string
	for _, c := range r.GetSpec().GetConstraints() {
		if strings.HasPrefix(c, activities.ReplanNotePrefix) {
			out = append(out, c)
		}
	}
	return out
}

func escalationOptions(r interface{ AsMap() map[string]any }) []any {
	opts, _ := r.AsMap()["options"].([]any)
	return opts
}

// A SPEC attribution surfaced by the graph (harness escalation → needs_input node) re-plans instead of asking a
// human; the old thread and the old plan's tasks are released and a new graph run completes the new plan.
func TestReplanOnSpecAttribution(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.NeedsInput["T-1"] = specFailure
	h.world.PlanScript = []*aiv1.WorkPlan{nil, replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "plan-hash-2", "b")}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 2, h.world.PlanCalls)
	require.Empty(t, replanContext(h.world.PlanRequests[0]), "first plan carries no re-plan context")
	notes := replanContext(h.world.PlanRequests[1])
	require.Len(t, notes, 1)
	require.Contains(t, notes[0], "spec_attribution")
	require.Contains(t, notes[0], "task T-1")
	require.Contains(t, notes[0], "AC-02 contradicts AC-01")
	require.Empty(t, h.world.Questions(), "a SPEC attribution is re-planned, not asked")

	require.Equal(t, "plan-hash-2", res.PlanHash)
	require.Equal(t, "thread-WI-1:plan-hash-2", res.ThreadID)
	require.Equal(t, "cancelled", h.world.GraphStatus("thread-WI-1"), "old graph thread stopped")
	_, tasks, _, _ := h.world.Snapshot()
	require.Equal(t, []string{"cancelled"}, tos(transitionsOf(tasks, "task-T-1")), "old plan's open tasks cancelled")
	require.Equal(t, []string{"cancelled"}, tos(transitionsOf(tasks, "task-T-2")))
	require.Equal(t, []string{"completed"}, tos(transitionsOf(tasks, "task-T-1b")))
	require.Equal(t, []string{"completed"}, tos(transitionsOf(tasks, "task-T-2b")))
	require.Equal(t, domain.TaskCompleted, res.Tasks["T-1b"].Status)
	require.NotContains(t, res.Tasks, "T-1")
	require.True(t, h.world.HasEvent("plan.replan_started"))
	require.True(t, h.world.HasEvent("plan.replanned"))
	require.Equal(t, 1, h.describe().Replans)
}

// MaxReplans (default 1) bounds re-planning: a second SPEC attribution falls back to the existing path (the
// escalation question goes to a human).
func TestReplanLimitFallsBackToEscalation(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.NeedsInput["T-1"] = specFailure
	p2 := proto.Clone(fakes.DefaultPlan(commonv1.RiskTier_RISK_TIER_T1)).(*aiv1.WorkPlan)
	p2.PlanHash = "plan-hash-2" // same task ids: the new graph hits the same SPEC failure
	h.world.PlanScript = []*aiv1.WorkPlan{nil, p2}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(3*time.Hour, model.SignalAnswer, "user:po", map[string]any{"answer": "AC-02 wins; drop AC-01's expiry clause"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 2, h.world.PlanCalls, "exactly one re-plan")
	qs := h.world.Questions()
	require.Len(t, qs, 1, "the second SPEC attribution is escalated to a human")
	require.Equal(t, specFailure, qs[0].Text)
	require.Equal(t, 1, h.describe().Replans)
}

func TestReplanLimitTwo(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.NeedsInput["T-1"] = specFailure
	p2 := proto.Clone(fakes.DefaultPlan(commonv1.RiskTier_RISK_TIER_T1)).(*aiv1.WorkPlan)
	p2.PlanHash = "plan-hash-2"
	h.world.PlanScript = []*aiv1.WorkPlan{nil, p2, replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "plan-hash-3", "c")}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{MaxReplans: 2}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 3, h.world.PlanCalls)
	require.Len(t, replanContext(h.world.PlanRequests[2]), 2, "every earlier failure is carried into the next re-plan")
	require.Empty(t, h.world.Questions())
	require.Equal(t, "plan-hash-3", res.PlanHash)
	require.Equal(t, 2, h.describe().Replans)
}

// MaxReplans < 0 disables re-planning: SPEC attributions take the pre-existing human path.
func TestReplanDisabled(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.NeedsInput["T-1"] = specFailure
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalAnswer, "user:po", map[string]any{"answer": "drop AC-01's expiry clause"})
	res := h.run(input(model.Options{MaxReplans: -1}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 1, h.world.PlanCalls)
	require.Len(t, h.world.Questions(), 1)
}

// A human picks the new "replan" option on a repair-limit escalation: the escalated task is cancelled with the old
// plan and the new plan completes; the human comment reaches PlanWork.
func TestHumanReplanOnTaskEscalation(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.GateFailures["task-T-1"] = 100
	h.world.PlanScript = []*aiv1.WorkPlan{nil, replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "plan-hash-2", "b")}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(5*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "replan", "comment": "split the mailer out"})
	res := h.run(input(model.Options{RepairLoops: 1}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Len(t, h.world.Escalations, 1)
	require.Equal(t, []any{"retry", "cancel", "replan"}, escalationOptions(h.world.Escalations[0].GetDiagnosis()))
	_, tasks, _, _ := h.world.Snapshot()
	require.Equal(t, []string{"needs_fix", "escalated", "cancelled"}, tos(transitionsOf(tasks, "task-T-1")))
	require.Equal(t, []string{"completed"}, tos(transitionsOf(tasks, "task-T-1b")))
	notes := replanContext(h.world.PlanRequests[1])
	require.Len(t, notes, 1)
	require.Contains(t, notes[0], "human_replan")
	require.Contains(t, notes[0], "split the mailer out")
}

// Once the budget is spent "replan" is no longer offered, and a "replan" decision takes the existing path (cancel).
func TestHumanReplanWithoutBudgetCancels(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.GateFailures["task-T-1"] = 100
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(5*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "replan"})
	res := h.run(input(model.Options{RepairLoops: 1, MaxReplans: -1}))

	require.Equal(t, model.StatusCancelled, res.Status, res.Reason)
	require.Equal(t, []any{"retry", "cancel"}, escalationOptions(h.world.Escalations[0].GetDiagnosis()))
	require.Equal(t, 1, h.world.PlanCalls)
}

// A graph run that fails with a SPEC-class reason re-plans instead of restarting the same plan.
func TestReplanOnGraphFailureWithSpecAttribution(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.GraphFailOnce = true
	h.world.GraphFailReason = "T-1: failed (failure_class=SPEC: ac_contradictory)"
	h.world.PlanScript = []*aiv1.WorkPlan{nil, replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "plan-hash-2", "b")}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 2, h.world.PlanCalls)
	require.Contains(t, replanContext(h.world.PlanRequests[1])[0], "graph_failed_spec_attribution")
	require.Equal(t, "plan-hash-2", res.PlanHash)
}

// A failing gate whose reasons carry a SPEC attribution re-plans instead of burning repair attempts.
func TestReplanOnGateSpecAttribution(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.GateFailures["task-T-1"] = 100
	h.world.GateFailReason = "ac_contradictory: AC-01 and AC-02 cannot both hold"
	h.world.PlanScript = []*aiv1.WorkPlan{nil, replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "plan-hash-2", "b")}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{RepairLoops: 3}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	_, tasks, _, _ := h.world.Snapshot()
	require.Equal(t, []string{"needs_fix", "cancelled"}, tos(transitionsOf(tasks, "task-T-1")))
	require.Empty(t, h.world.Escalations)
	require.Contains(t, replanContext(h.world.PlanRequests[1])[0], "gate_spec_attribution")
}

// A re-plan that returns the unchanged plan cannot help (same LangGraph thread): fail closed and escalate.
func TestReplanUnchangedPlanFails(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.NeedsInput["T-1"] = specFailure
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusFailed, res.Status)
	require.Contains(t, res.Reason, "unchanged plan")
	require.NotNil(t, h.world.InboxByAction("escalation"))
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, "cancelled", wi[len(wi)-1])
}
