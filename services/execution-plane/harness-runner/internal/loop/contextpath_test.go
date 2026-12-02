package loop

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

func TestContextBudgetDerivedFromModelWindow(t *testing.T) {
	if got := ContextBudget(200_000, 0, 0); got != 61_250 { // (200k − 25k reserve) × 0.35
		t.Fatalf("200k window: %d", got)
	}
	if got := ContextBudget(0, 0, 0); got != legacyContextTokens {
		t.Fatalf("unknown window ⇒ legacy budget: %d", got)
	}
	if got := ContextBudget(1_000_000, 50_000, 0.2); got != 190_000 {
		t.Fatalf("explicit reserve/share: %d", got)
	}
	if got := ContextBudget(10_000, 0, 0); got != 4000 {
		t.Fatalf("floor: %d", got)
	}
	// per model: the router's window, capped by the adapter's MaxContextTokens; Config.ContextTokens overrides
	h := build(t, hopts{})
	r := router.New(router.Config{})
	r.SetModels([]router.ModelInfo{{Model: "mock-balanced", ContextWindow: 1_000_000}})
	h.ctl.D.Router = r
	if got, want := h.ctl.contextTokens("mock-balanced"), ContextBudget(200_000, 0, 0); got != want {
		t.Fatalf("capped by adapter MaxContextTokens: %d want %d", got, want)
	}
	if got, want := h.ctl.contextTokens("mock-fast"), ContextBudget(64_000, 0, 0); got != want {
		t.Fatalf("per-model default window: %d want %d", got, want)
	}
	h.ctl.Cfg.ContextTokens = 1234
	if h.ctl.contextTokens("mock-balanced") != 1234 {
		t.Fatal("explicit ContextTokens wins")
	}
}

func TestMemoryAndFailuresOnlyThroughContextEngine(t *testing.T) {
	calls := 0
	script := adapters.TurnFn(func(adapters.MockTurnContext) ([]adapters.Event, error) {
		calls++
		switch calls {
		case 1:
			return []adapters.Event{tool("fs.read", map[string]any{"path": "src/auth/login.ts"}, "c1"), write("src/auth/login.ts", good, "c2"), usage(100, 10, 0)}, nil
		case 2:
			return []adapters.Event{{Type: adapters.EvError, Code: "INTERNAL", Message: "model produced garbage"}}, nil
		}
		return []adapters.Event{claim("done")}, nil
	})
	h := build(t, hopts{turns: []adapters.MockTurn{script}, mock: adapters.MockOptions{OnExhausted: "repeat_last"}})
	r := h.run(t, 1)
	if r.Outcome != ReadyForVerification {
		t.Fatalf("%s: %s", r.Outcome, r.Reason)
	}
	if len(h.memory.Retrieved) != 0 {
		t.Fatalf("the harness must not retrieve memory itself: %d", len(h.memory.Retrieved))
	}
	// start: one budgeted package for the routed model; journaled memory ids come from the engine's slot
	first := h.ctxsvc.Reqs[0]
	if first.MemoryQuery != "" {
		t.Fatalf("the start package keeps the goal-derived memory query: %q", first.MemoryQuery)
	}
	if first.TokenBudget != h.ctl.contextTokens("mock-balanced") {
		t.Fatalf("budget %d", first.TokenBudget)
	}
	var sawFailureReq bool
	for _, q := range h.ctxsvc.Reqs[1:] {
		for _, tr := range q.ToolResults {
			if tr.Capability == "harness.failure" && tr.Failed && strings.Contains(tr.Output, "model produced garbage") {
				sawFailureReq = true
				if len(q.ToolResults) < 2 || q.ToolResults[0].CallId != "c1" {
					t.Fatalf("recent tool results must be sent with the failure: %+v", q.ToolResults)
				}
				if q.TokenBudget != max(h.ctl.contextTokens("mock-frontier")/4, 2000) {
					t.Fatalf("failure context budget follows the NEW model: %d", q.TokenBudget)
				}
				if !strings.Contains(q.MemoryQuery, "model produced garbage") {
					t.Fatalf("the failure signature is the memory query: %q", q.MemoryQuery)
				}
			}
		}
	}
	if !sawFailureReq {
		t.Fatal("the failure must be sent to the Context Engine as a failed tool result")
	}
	repair := h.exec.Inputs[2].Input.Message
	if !strings.Contains(repair, "registry flakes") || !strings.Contains(repair, `<msn:context name="memory"`) || strings.Contains(repair, "Similar past failures") {
		t.Fatalf("similar failures come from the engine's framed memory slot only:\n%s", repair)
	}
	var memEntries, routed int
	for _, e := range h.journal(t) {
		var p map[string]any
		_ = json.Unmarshal(e.Payload, &p)
		switch e.Kind {
		case state.KMemoryRetrieved:
			memEntries++
			if p["via"] != "context_engine" {
				t.Fatalf("memory journal: %v", p)
			}
		case state.KRecoveryApplied:
			if p["kind"] == "model_routed" {
				routed++
				rt, _ := p["routing"].(map[string]any)
				if rt["model"] != "mock-frontier" || len(rt["reasons"].([]any)) == 0 {
					t.Fatalf("explainable switch: %v", p)
				}
			}
		}
	}
	if memEntries < 2 || routed != 1 {
		t.Fatalf("journal: memory %d routed %d", memEntries, routed)
	}
}

func TestFailureMemoryQueryIsCollapsedAndBounded(t *testing.T) {
	if got := failureMemoryQuery("CHECK_FAILED:  unit_test\n\tfailed  at x"); got != "CHECK_FAILED: unit_test failed at x" {
		t.Fatalf("%q", got)
	}
	if got := failureMemoryQuery(strings.Repeat("a ", 2000)); len(got) > maxMemoryQuery {
		t.Fatalf("not bounded: %d", len(got))
	}
}
