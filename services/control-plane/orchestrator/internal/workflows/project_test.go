package workflows_test

import (
	"strings"
	"testing"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/fakes"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/workflows"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"
)

// projectRule answers Inbox items of the fake world: match on action prefix or kind, then signal.
type projectRule struct {
	match  string // action prefix, or kind ("question" / "escalation")
	signal string
	data   map[string]any
	actor  string
}

type projectHarness struct {
	t       *testing.T
	env     *testsuite.TestWorkflowEnvironment
	world   *fakes.World
	rules   []projectRule
	handled map[string]bool
}

func newProjectHarness(t *testing.T, mode string) *projectHarness {
	t.Helper()
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	env.SetTestTimeout(30 * time.Second)
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T2)
	w.Prj = fakes.NewProjectWorld(mode)
	clients, stop := fakes.StartBufconn(w)
	t.Cleanup(stop)
	env.RegisterWorkflowWithOptions(workflows.ProjectLifecycle, workflow.RegisterOptions{Name: model.ProjectWorkflowName})
	env.RegisterActivity(activities.New(clients, nil))
	return &projectHarness{t: t, env: env, world: w, handled: map[string]bool{}}
}

func (h *projectHarness) on(match, signal string, data map[string]any) {
	h.rules = append(h.rules, projectRule{match: match, signal: signal, data: data, actor: "user:alice"})
}

// responder: every simulated 30s, answers the open Inbox items matching a rule (once each).
func (h *projectHarness) respond() {
	h.env.RegisterDelayedCallback(func() {
		_, _, inbox, _ := h.world.Snapshot()
		for _, it := range inbox {
			if h.handled[it.ID] {
				continue
			}
			for _, r := range h.rules {
				if (r.match == it.Kind) || (it.Action != "" && strings.HasPrefix(it.Action, r.match)) {
					h.handled[it.ID] = true
					d := map[string]any{"inbox_item_id": it.ID}
					for k, v := range r.data {
						d[k] = v
					}
					h.env.SignalWorkflow(r.signal, model.SignalPayload{Actor: r.actor, Data: d})
					break
				}
			}
		}
		h.respond()
	}, 30*time.Second)
}

func projectInput(mode string, b model.ProjectBudget) model.ProjectInput {
	return model.ProjectInput{Scope: model.Scope{TenantID: "acme", ProjectID: "p1", Principal: "user:alice"}, RunID: "prun_1", EpicWorkItemID: "EPIC-1",
		Title: "CRM", Request: "Tôi muốn xây dựng một hệ thống CRM quản lý khách hàng, nhân viên kinh doanh, cơ hội bán hàng và báo cáo doanh thu", Mode: mode, Budget: b,
		Options: model.ProjectOptions{PollInterval: time.Minute}}
}

func (h *projectHarness) run(in model.ProjectInput) model.ProjectResult {
	h.t.Helper()
	h.respond()
	h.env.ExecuteWorkflow(model.ProjectWorkflowName, in)
	require.True(h.t, h.env.IsWorkflowCompleted())
	require.NoError(h.t, h.env.GetWorkflowError())
	var res model.ProjectResult
	require.NoError(h.t, h.env.GetWorkflowResult(&res))
	return res
}

func approve() map[string]any { return map[string]any{"approved": true, "decision": "approved"} }

func TestProjectRequesterHappyPath(t *testing.T) {
	h := newProjectHarness(t, "requester")
	h.on("project.prd", model.SignalApprovalDecided, approve())
	res := h.run(projectInput("requester", model.ProjectBudget{WipLimit: 2}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 4, res.Stories)
	require.Equal(t, 4, res.Delivered)
	require.Equal(t, "rel-1", res.ReleaseID)
	p := h.world.Prj
	require.True(t, p.PRD, "PRD confirmed on the platform")
	// the requester was asked exactly once (PRD); the backlog was accepted by policy
	_, _, inbox, _ := h.world.Snapshot()
	approvals := 0
	for _, it := range inbox {
		if it.Kind == "approval" {
			approvals++
			require.True(t, strings.HasPrefix(it.Action, "project.prd:EPIC-1"), it.Action)
		}
	}
	require.Equal(t, 1, approvals)
	require.Contains(t, p.Classified, "project.backlog_accept")
	require.Equal(t, 1, p.Count("deliver"))
	require.Equal(t, "done", p.Finished["status"])
	require.Contains(t, p.Phases, model.PrjPhaseDelivered)
	require.ElementsMatch(t, []string{"S-F-1-1", "S-F-1-2", "S-F-2-1", "S-F-2-2"}, p.Submitted)
	// release decision logged as business-critical production release
	found := false
	for _, d := range p.Decisions {
		if d["subtype"] == "production_release" {
			found = true
		}
	}
	require.True(t, found, "production release decision logged")
}

func TestProjectSupervisedAsksBacklogAcceptance(t *testing.T) {
	h := newProjectHarness(t, "supervised")
	h.on("project.", model.SignalApprovalDecided, approve())
	res := h.run(projectInput("supervised", model.ProjectBudget{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	_, _, inbox, _ := h.world.Snapshot()
	var actions []string
	for _, it := range inbox {
		actions = append(actions, it.Action)
	}
	require.Contains(t, actions, "project.backlog_accept:EPIC-1:feature")
	require.Contains(t, actions, "project.backlog_accept:EPIC-1:story")
}

func TestProjectWipLimitAndDependencies(t *testing.T) {
	h := newProjectHarness(t, "requester")
	h.on("project.prd", model.SignalApprovalDecided, approve())
	p := h.world.Prj
	p.DependsOn["S-F-1-2"] = []string{"S-F-1-1"}
	p.Priority["S-F-2-2"] = "could"
	slow := []fakes.StoryFrame{{Status: "in_progress"}, {Status: "in_progress"}, {Status: "in_progress"}, {Status: "done"}}
	for _, id := range []string{"S-F-1-1", "S-F-1-2", "S-F-2-1", "S-F-2-2"} {
		p.Frames[id] = slow
	}
	res := h.run(projectInput("requester", model.ProjectBudget{WipLimit: 1}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	// WIP 1: one story at a time, must before could, dependency respected
	require.Equal(t, []string{"S-F-1-1", "S-F-1-2", "S-F-2-1", "S-F-2-2"}, p.Submitted)
}

func TestProjectBoundedReworkThenEscalation(t *testing.T) {
	h := newProjectHarness(t, "requester")
	h.on("project.prd", model.SignalApprovalDecided, approve())
	h.on("escalation", model.SignalApprovalDecided, map[string]any{"decision": "approved", "approved": true}) // skip the story
	h.on("project.acceptance", model.SignalApprovalDecided, approve())                                        // accept without it
	p := h.world.Prj
	bad := []fakes.StoryFrame{{Status: "in_progress"}, {Status: "in_progress", WorkflowStatus: "changes_requested"}}
	p.Frames["S-F-1-1"] = bad
	p.ReworkFrames["S-F-1-1"] = bad
	res := h.run(projectInput("requester", model.ProjectBudget{MaxReworkPerStory: 1}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, []string{"S-F-1-1"}, p.Reworked, "exactly one automatic rework")
	require.Len(t, h.world.Escalations, 1)
	require.Equal(t, 3, res.Delivered)
	rules := map[any]bool{}
	for _, d := range p.Decisions {
		rules[d["rule"]] = true
	}
	require.True(t, rules["bounded_automatic_rework"])
	require.True(t, rules["rework_budget_exhausted"])
}

func TestProjectBudgetStop(t *testing.T) {
	h := newProjectHarness(t, "requester")
	h.on("project.prd", model.SignalApprovalDecided, approve())
	h.on("project.budget", model.SignalApprovalDecided, map[string]any{"approved": false, "decision": "rejected"})
	p := h.world.Prj
	p.UsagePerPoll = 1
	for _, id := range []string{"S-F-1-1", "S-F-1-2", "S-F-2-1", "S-F-2-2"} {
		p.Frames[id] = []fakes.StoryFrame{{Status: "in_progress"}, {Status: "in_progress"}, {Status: "in_progress"}, {Status: "in_progress"}, {Status: "done"}}
	}
	res := h.run(projectInput("requester", model.ProjectBudget{MaxUSD: 2}))
	require.Equal(t, model.PrjStatusStopped, res.Status)
	require.Contains(t, res.Reason, "USD budget")
	require.Equal(t, "stopped", p.Finished["status"])
}

func TestProjectBudgetExtended(t *testing.T) {
	h := newProjectHarness(t, "requester")
	h.on("project.prd", model.SignalApprovalDecided, approve())
	h.on("project.budget", model.SignalApprovalDecided, map[string]any{"approved": true, "decision": "approved", "maxUsd": float64(1000)})
	h.world.Prj.UsagePerPoll = 1
	res := h.run(projectInput("requester", model.ProjectBudget{MaxUSD: 2}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
}

func TestProjectAsksOnlyBlockingQuestions(t *testing.T) {
	h := newProjectHarness(t, "requester")
	h.world.ClarifyScript = []fakes.ClarifyStep{{Ambiguity: 0.7, Questions: []*aiv1.Question{
		{QuestionId: "q1", Text: "Which currency are revenue reports in?", Blocking: true, Options: []string{"VND", "USD"}},
		{QuestionId: "q2", Text: "Preferred date format?", Blocking: false, Recommended: "ISO 8601"},
	}}}
	h.on("question", model.SignalAnswer, map[string]any{"answer": "VND"})
	h.on("project.prd", model.SignalApprovalDecided, approve())
	res := h.run(projectInput("requester", model.ProjectBudget{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	qs := h.world.Questions()
	require.Len(t, qs, 1, "only the blocking question reaches the requester")
	require.Contains(t, qs[0].Text, "currency")
}

func TestProjectPRDRevisionThenReject(t *testing.T) {
	h := newProjectHarness(t, "requester")
	h.on("project.prd", model.SignalApprovalDecided, map[string]any{"decision": "rejected", "approved": false})
	res := h.run(projectInput("requester", model.ProjectBudget{}))
	require.Equal(t, model.PrjStatusStopped, res.Status)
	require.Contains(t, res.Reason, "rejected the PRD")
	require.Equal(t, 0, h.world.Prj.Count("decompose"))
}

func TestProjectCancel(t *testing.T) {
	h := newProjectHarness(t, "requester")
	h.env.RegisterDelayedCallback(func() {
		h.env.SignalWorkflow(model.SignalCancel, model.SignalPayload{Actor: "user:alice", Data: map[string]any{"reason": "changed my mind"}})
	}, 10*time.Minute)
	res := h.run(projectInput("requester", model.ProjectBudget{}))
	require.Equal(t, model.StatusCancelled, res.Status)
	require.Equal(t, "cancelled", h.world.Prj.Finished["status"])
}

func TestProjectIgnoresAgentApprovals(t *testing.T) {
	h := newProjectHarness(t, "requester")
	h.rules = append(h.rules, projectRule{match: "project.prd", signal: model.SignalApprovalDecided, data: approve(), actor: "agent:product"})
	in := projectInput("requester", model.ProjectBudget{})
	in.Options.ApprovalTimeout = time.Hour
	res := h.run(in)
	require.Equal(t, model.PrjStatusStopped, res.Status, "an agent can never confirm the PRD")
	require.False(t, h.world.Prj.PRD)
}
