package loop

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

func entriesOf(j []state.JournalEntry, kind string) []map[string]any {
	var out []map[string]any
	for _, e := range j {
		if e.Kind == kind {
			var p map[string]any
			_ = json.Unmarshal(e.Payload, &p)
			out = append(out, p)
		}
	}
	return out
}

func TestPullRequestCreatedIsJournaled(t *testing.T) {
	calls := 0
	script := adapters.TurnFn(func(adapters.MockTurnContext) ([]adapters.Event, error) {
		calls++
		switch calls {
		case 1:
			return []adapters.Event{write("src/auth/login.ts", good, "c1"), tool("scm.pr.create", map[string]any{"title": "x"}, "c2"),
				tool("pr.publish_result", map[string]any{"head": "msn/wi"}, "c3")}, nil
		}
		return []adapters.Event{claim("done")}, nil
	})
	h := build(t, hopts{turns: []adapters.MockTurn{script}, mock: adapters.MockOptions{OnExhausted: "repeat_last"}})
	h.tools.catalog["scm.pr.create"] = ToolDescriptor{ToolID: "tool.scm.pr.create", Capability: "scm.pr.create", SideEffectClass: "SE1"}
	h.tools.catalog["pr.publish_result"] = ToolDescriptor{ToolID: "tool.pr.publish_result", Capability: "pr.publish_result", SideEffectClass: "SE1"}
	h.tools.handlers["scm.pr.create"] = func(ToolRequest) ToolResult {
		return ToolResult{OK: true, Backend: "github", Items: []map[string]any{{"number": 21, "url": "https://github.test/acme/app/pull/21"}}}
	}
	h.tools.handlers["pr.publish_result"] = func(ToolRequest) ToolResult { // already open: nothing created
		return ToolResult{OK: true, Backend: "github", Items: []map[string]any{{"number": 21, "created": false}}}
	}
	h.run(t, 1)
	prs := entriesOf(h.journal(t), state.KPullRequestCreated)
	if len(prs) != 1 || prs[0]["url"] != "https://github.test/acme/app/pull/21" || prs[0]["capability"] != "scm.pr.create" {
		t.Fatalf("exactly one scm.pull_request.created: %v", prs)
	}
}

func failingThenDone() adapters.MockTurn {
	calls := 0
	return adapters.TurnFn(func(adapters.MockTurnContext) ([]adapters.Event, error) {
		calls++
		if calls == 1 {
			return []adapters.Event{{Type: adapters.EvError, Code: "INTERNAL", Message: "model produced garbage"}}, nil
		}
		return []adapters.Event{claim("done")}, nil
	})
}

func postured(p map[string]int) *router.Router {
	r := router.New(router.Config{})
	var ms []router.ModelInfo
	for m, v := range p {
		ms = append(ms, router.ModelInfo{Model: m, Posture: &v})
	}
	r.SetModels(ms)
	return r
}

func TestModelFailoverJournalsPosture(t *testing.T) {
	h := build(t, hopts{turns: []adapters.MockTurn{failingThenDone()}, mock: adapters.MockOptions{OnExhausted: "repeat_last"},
		rtr: postured(map[string]int{"mock-balanced": 50, "mock-frontier": 60})})
	h.run(t, 1)
	fo := entriesOf(h.journal(t), state.KModelFailover)
	if len(fo) != 1 || fo[0]["from_model"] != "mock-balanced" || fo[0]["to_model"] != "mock-frontier" || fo[0]["from_posture"] != 50.0 || fo[0]["to_posture"] != 60.0 {
		t.Fatalf("model.failover: %v", fo)
	}
}

func TestModelFailoverNeverLowersPosture(t *testing.T) {
	h := build(t, hopts{turns: []adapters.MockTurn{failingThenDone()}, mock: adapters.MockOptions{OnExhausted: "repeat_last"},
		rtr: postured(map[string]int{"mock-balanced": 80, "mock-frontier": 40})})
	r := h.run(t, 1)
	if r.Outcome != Escalated || !strings.Contains(r.Reason, "posture") {
		t.Fatalf("lower posture must pause, not fail over: %s %s", r.Outcome, r.Reason)
	}
	if fo := entriesOf(h.journal(t), state.KModelFailover); len(fo) != 0 {
		t.Fatalf("no failover: %v", fo)
	}
}
