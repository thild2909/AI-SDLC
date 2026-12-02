package loop

import (
	"strings"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

func delegateCall(id string, paths ...string) adapters.Event {
	ps := []any{}
	for _, p := range paths {
		ps = append(ps, p)
	}
	return tool(DelegateCapability, map[string]any{"role": "qa", "goal": "write the login API tests", "acceptance": []any{"401 on a bad password is tested"},
		"ownership_paths": ps, "side_effect_class": "SE1", "reason": "parallel test writing"}, id)
}

func delegationCfg(c *Config) {
	c.Delegation = DelegationConfig{Enabled: true, PollInterval: time.Millisecond}
}

func TestDelegationRunsChildAndParentWaitsForIt(t *testing.T) {
	orch := &clients.FakeOrchestrator{OnPoll: func(n int, f *clients.FakeOrchestrator) {
		if n >= 2 {
			f.Finish("dg_1", "completed", "3 tests added", "ev_child_1")
		}
	}}
	h := build(t, hopts{orch: orch, cfg: delegationCfg, contract: makeContract(t, contractOpts{ownership: []string{"src/auth/**"}}), turns: []adapters.MockTurn{
		// delegate, then try to write into the lent path in the same turn (denied), and do own work
		turn(delegateCall("d1", "src/auth/tests/**"), write("src/auth/tests/login.test.ts", "x", "w1"), write("src/auth/login.ts", good, "w2"), usage(1000, 100, 0)),
		turn(claim("done")), // child still open ⇒ waits, results arrive ⇒ claim not verified
		turn(claim("done, child tests reviewed")),
	}})
	r := h.run(t, 7)
	if r.Outcome != ReadyForVerification {
		t.Fatalf("%s: %s", r.Outcome, r.Reason)
	}
	if len(orch.Requests) != 1 {
		t.Fatalf("one delegation: %d", len(orch.Requests))
	}
	q := orch.Requests[0]
	if q.ParentTaskId != h.contract.TaskId || q.ParentFencingToken != 7 || q.WorkItemId != "wi_1" || q.Role != "qa" || q.SideEffectClass != "SE1" {
		t.Fatalf("request %+v", q)
	}
	cc := q.ChildContract
	if cc.TaskId != "" || cc.ContractHash != "" || cc.Role != commonv1.AgentRole_AGENT_ROLE_QA || len(cc.Acceptance) != 1 || cc.Scope.TenantId != tenant {
		t.Fatalf("child draft %+v", cc)
	}
	// budget inheritance: half of what the parent had left when it delegated (200k − 1.1k used ⇒ ≤ 100k)
	if cc.Budget.Tokens <= 0 || cc.Budget.Tokens > 100_000 || cc.Budget.Usd <= 0 || cc.Budget.Usd > 2.5 {
		t.Fatalf("child budget %+v", cc.Budget)
	}
	if h.tools.count("fs.write") != 1 {
		t.Fatalf("the write into the lent path must be denied (writes executed: %d)", h.tools.count("fs.write"))
	}
	in2 := h.exec.Inputs[1].Input
	var lent bool
	for _, x := range in2.ToolResults {
		if x.CallID == "w1" && x.Status == "denied" && strings.Contains(x.Message, "delegated to open sub-task dg_1") {
			lent = true
		}
	}
	if !lent {
		t.Fatalf("lent path denial fed back: %+v", in2.ToolResults)
	}
	in3 := h.exec.Inputs[2].Input.Message
	if !strings.Contains(in3, "sub-task dg_1 (qa, task child_1): COMPLETED — 3 tests added") || !strings.Contains(in3, "claim again") {
		t.Fatalf("child result delivered before the claim is verified:\n%s", in3)
	}
	k := kinds(h.journal(t))
	if k[KDelegationRequested] != 1 || k[KDelegationUpdated] < 2 || k[state.KCompletionReject] < 1 {
		t.Fatalf("journal %v", k)
	}
}

func TestDelegationRefusals(t *testing.T) {
	ct := func() *commonv1.TaskContract {
		return makeContract(t, contractOpts{ownership: []string{"src/auth/**"}})
	}
	cases := []struct {
		name   string
		o      hopts
		call   adapters.Event
		want   string
		orchIn bool
	}{
		{"disabled", hopts{orch: &clients.FakeOrchestrator{}}, delegateCall("d1", "src/auth/a/**"), "not enabled", false},
		{"outside parent ownership", hopts{orch: &clients.FakeOrchestrator{}, cfg: delegationCfg}, delegateCall("d1", "src/billing/**"), "outside the parent's ownership", false},
		{"orchestrator refuses", hopts{orch: &clients.FakeOrchestrator{Refuse: "delegation depth limit 2 reached"}, cfg: delegationCfg}, delegateCall("d1", "src/auth/a/**"), "depth limit", false},
		{"policy denies", hopts{orch: &clients.FakeOrchestrator{}, cfg: delegationCfg, policy: &clients.FakePolicy{Rule: func(r *platformv1.PolicyRequest) (string, string, error) {
			if r.Phase == "TOOL_CALL" && r.Capability == DelegateCapability {
				return "deny", "agents of this project may not delegate", nil
			}
			return "allow", "", nil
		}}}, delegateCall("d1", "src/auth/a/**"), "may not delegate", false},
		{"SE ceiling", hopts{orch: &clients.FakeOrchestrator{}, cfg: delegationCfg}, tool(DelegateCapability, map[string]any{"role": "devops", "goal": "deploy",
			"acceptance": []any{"deployed"}, "ownership_paths": []any{"src/auth/x"}, "side_effect_class": "SE3"}, "d1"), "exceeds the delegation ceiling", false},
		{"bad input", hopts{orch: &clients.FakeOrchestrator{}, cfg: delegationCfg}, tool(DelegateCapability, map[string]any{"role": "qa"}, "d1"), "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			o := tc.o
			o.contract = ct()
			o.turns = []adapters.MockTurn{turn(tc.call, write("src/auth/login.ts", good, "w2")), turn(claim("done"))}
			h := build(t, o)
			r := h.run(t, 1)
			if r.Outcome != ReadyForVerification {
				t.Fatalf("a refused delegation does not stop the parent: %s %s", r.Outcome, r.Reason)
			}
			res := h.exec.Inputs[1].Input.ToolResults[0]
			if res.Status == "ok" || !strings.Contains(res.Message, tc.want) {
				t.Fatalf("result %+v", res)
			}
			if n := len(o.orch.Requests); (n > 0) != tc.orchIn {
				t.Fatalf("forwarded to the orchestrator: %d", n)
			}
		})
	}
}

func TestDelegationWaitTimeoutCancelsChildren(t *testing.T) {
	var h *harness
	orch := &clients.FakeOrchestrator{OnPoll: func(n int, f *clients.FakeOrchestrator) { h.clock.Advance(3 * time.Hour) }}
	h = build(t, hopts{orch: orch, cfg: delegationCfg, contract: makeContract(t, contractOpts{ownership: []string{"src/**"}, wall: 100_000}), turns: []adapters.MockTurn{
		turn(delegateCall("d1", "src/auth/tests/**")), // only delegated ⇒ waits
		turn(write("src/auth/login.ts", good, "w2")),
		turn(claim("done")),
	}})
	h.ctl.Cfg.Delegation.WaitTimeout = time.Hour
	r := h.run(t, 1)
	if r.Outcome != ReadyForVerification {
		t.Fatalf("%s: %s", r.Outcome, r.Reason)
	}
	if len(orch.Cancelled) != 1 || orch.Cancelled[0] != "dg_1" {
		t.Fatalf("timed-out child cancelled: %v", orch.Cancelled)
	}
	if !strings.Contains(h.exec.Inputs[1].Input.Message, "CANCELLED") {
		t.Fatalf("cancellation delivered: %s", h.exec.Inputs[1].Input.Message)
	}
}

func TestParentCancelCancelsOpenChildren(t *testing.T) {
	var h *harness
	ctl := NewControl()
	orch := &clients.FakeOrchestrator{}
	h = build(t, hopts{orch: orch, cfg: delegationCfg, contract: makeContract(t, contractOpts{ownership: []string{"src/**"}}), turns: []adapters.MockTurn{
		turn(delegateCall("d1", "src/auth/tests/**"), write("src/auth/login.ts", good, "w2")),
		adapters.TurnFn(func(adapters.MockTurnContext) ([]adapters.Event, error) {
			ctl.Cancel("human:alice", "stop")
			return []adapters.Event{text("ok")}, nil
		}),
	}})
	r, err := h.ctl.RunTask(t.Context(), TaskRequest{Contract: h.contract, FencingToken: 1, Attestation: h.att, Control: ctl})
	if err != nil || r.Outcome != Cancelled {
		t.Fatalf("%+v %v", r, err)
	}
	if len(orch.Cancelled) != 1 {
		t.Fatalf("open children are cancelled with the parent: %v", orch.Cancelled)
	}
}

func TestPathWithin(t *testing.T) {
	for _, c := range []struct {
		child, parent string
		want          bool
	}{
		{"src/auth/tests/**", "src/auth/**", true}, {"src/auth/x.ts", "src/auth", true}, {"src/authx/y", "src/auth", false},
		{"src/billing/**", "src/auth/**", false}, {"anything", "**", true}, {"src/auth/a.ts", "src/*/a.ts", true}, {"src/**", "src/auth/**", false},
	} {
		if got := pathWithin(c.child, c.parent); got != c.want {
			t.Errorf("pathWithin(%q, %q) = %v", c.child, c.parent, got)
		}
	}
}
