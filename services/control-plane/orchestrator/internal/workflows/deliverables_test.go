package workflows_test

import (
	"strings"
	"testing"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/fakes"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
)

// deliverables returns the `deliverable.recorded` payloads of one source, in emission order.
func deliverables(w *fakes.World, source string) []map[string]any {
	var out []map[string]any
	for _, p := range w.EventPayloads["deliverable.recorded"] {
		if p["source"] == source {
			out = append(out, p)
		}
	}
	return out
}

func statuses(ps []map[string]any) []string {
	var out []string
	for _, p := range ps {
		out = append(out, p["status"].(string))
	}
	return out
}

func richSpec(w *fakes.World) {
	w.Spec.Rules = []string{"BR-1: a reset link is single use"}
	w.Spec.BehaviorsEars = []string{"WHEN a user requests a reset THE system SHALL email a link"}
	w.Spec.Constraints = []string{"NFR: email within 60s"}
	w.Spec.Requirements = []*aiv1.Requirement{{Id: "FR-1", Kind: "functional", Text: "send reset email", AcceptanceRefs: []string{"AC-01"}}}
}

func requireFullSpec(t *testing.T, p map[string]any) {
	t.Helper()
	require.Equal(t, "product", p["produced_by"])
	d := p["data"].(map[string]any)
	require.Equal(t, "Users can reset their password", d["goal"])
	require.Equal(t, []any{"BR-1: a reset link is single use"}, d["rules"])
	require.Len(t, d["behaviors_ears"], 1)
	require.Len(t, d["constraints"], 1)
	require.Len(t, d["acceptance"], 2)
	require.Len(t, d["requirements"], 1)
	require.Equal(t, []any{"SSO"}, d["non_goals"])
	require.InDelta(t, 0.95, d["replay_score"], 1e-9)
	require.Equal(t, true, d["g1_passed"])
	require.Contains(t, d, "answered")
}

func requireFullPlan(t *testing.T, p map[string]any) {
	t.Helper()
	require.Equal(t, "planner", p["produced_by"])
	d := p["data"].(map[string]any)
	require.Equal(t, "plan-hash-1", d["plan_hash"])
	require.NotEmpty(t, d["plan_id"])
	tasks := d["tasks"].([]any)
	require.GreaterOrEqual(t, len(tasks), 2)
	require.NotEmpty(t, tasks[0].(map[string]any)["role"])
}

// T0: nothing needs a human, yet the discovery brief, the spec (draft → approved by rule) and the plan are recorded
// with their full content (wil-deliverables).
func TestDeliverablesRecordedAtT0(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T0)
	richSpec(h.world)
	res := h.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)

	briefs := deliverables(h.world, "discovery_brief")
	require.Len(t, briefs, 1)
	require.Equal(t, "approved", briefs[0]["status"], "no G0 below T3: accepted by rule")
	bd := briefs[0]["data"].(map[string]any)
	require.Equal(t, "users cannot reset their password without support", bd["brief"].(map[string]any)["problem"])
	require.Equal(t, []any{"problem", "users", "success_metrics"}, bd["required_topics"])

	specs := deliverables(h.world, "spec")
	require.Equal(t, []string{"draft", "approved"}, statuses(specs))
	for _, p := range specs {
		requireFullSpec(t, p)
	}
	require.EqualValues(t, 1, specs[0]["version"])

	plans := deliverables(h.world, "plan")
	require.Equal(t, []string{"draft", "approved"}, statuses(plans))
	requireFullPlan(t, plans[1])
}

// T2: spec and plan go draft → in_review → approved through the human approvals.
func TestDeliverablesRecordedAtT2(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	richSpec(h.world)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", map[string]any{"approved": true})
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:tech-lead", map[string]any{"decision": "approved"})
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:release-mgr", map[string]any{"decision": "approved"})
	res := h.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)

	require.Len(t, deliverables(h.world, "discovery_brief"), 1)
	specs := deliverables(h.world, "spec")
	require.Equal(t, []string{"draft", "in_review", "approved"}, statuses(specs))
	for _, p := range specs {
		requireFullSpec(t, p)
	}
	plans := deliverables(h.world, "plan")
	require.Equal(t, []string{"draft", "in_review", "approved"}, statuses(plans))
	for _, p := range plans {
		requireFullPlan(t, p)
	}
}

// Project runs record the epic's discovery brief and PRD (full spec), and the PRD confirmation package carries the
// business rules and behaviours.
func TestProjectPRDDeliverableAndPackage(t *testing.T) {
	h := newProjectHarness(t, "requester")
	richSpec(h.world)
	h.on("project.prd", model.SignalApprovalDecided, approve())
	res := h.run(projectInput("requester", model.ProjectBudget{WipLimit: 2}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)

	prds := deliverables(h.world, "prd")
	require.Equal(t, []string{"draft", "in_review", "approved"}, statuses(prds))
	d := prds[2]["data"].(map[string]any)
	require.Equal(t, []any{"BR-1: a reset link is single use"}, d["rules"])
	require.Len(t, d["behaviors_ears"], 1)
	require.Len(t, d["acceptance"], 2)
	require.Equal(t, "CRM", d["title"])
	require.Len(t, deliverables(h.world, "discovery_brief"), 1)

	_, _, inbox, _ := h.world.Snapshot()
	found := false
	for _, it := range inbox {
		if strings.HasPrefix(it.Action, "project.prd:") {
			found = true
			require.Equal(t, []any{"BR-1: a reset link is single use"}, it.Package["rules"])
			require.Len(t, it.Package["behaviors"], 1)
			require.NotNil(t, it.Package["spec"])
		}
	}
	require.True(t, found)
}
