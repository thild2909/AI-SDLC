package router

import (
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

func TestRouter(t *testing.T) {
	r := New(Config{})
	d, err := r.Route(Request{AdapterID: "claude-code", Role: "developer", RiskTier: "T1"})
	if err != nil || d.Tier != Balanced || d.Model != "claude-sonnet-5-5" || len(d.Reasons) == 0 {
		t.Fatalf("%+v %v", d, err)
	}
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T3"}); d.Tier != Frontier {
		t.Fatal("T3 ⇒ frontier")
	}
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T0"}); d.Tier != Fast {
		t.Fatal("T0 downgrade")
	}
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "reviewer", RiskTier: "T0"}); d.Tier != Frontier {
		t.Fatal("critical roles never downgraded")
	}
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "security", RiskTier: "T1", Hint: Fast}); d.Tier != Frontier || !strings.Contains(strings.Join(d.Reasons, ";"), "ignored") {
		t.Fatal("critical hint downgrade must be ignored")
	}
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T1", PriorFailures: []string{"MODEL"}}); d.Tier != Frontier || !d.Escalated {
		t.Fatal("MODEL failure escalates")
	}
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "docs", RiskTier: "T1", PriorFailures: []string{"CODE_LOGIC", "CODE_COMPILE"}}); d.Tier != Balanced {
		t.Fatalf("repeated code failures escalate: %+v", d)
	}
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T1", AcceptanceN: 8}); d.Tier != Frontier {
		t.Fatal("large task goes up")
	}
	d, _ = r.Route(Request{AdapterID: "mock", Role: "architect", RiskTier: "T1", ForceEscalate: true})
	if d.Escalated || !strings.Contains(strings.Join(d.Reasons, ";"), "not possible") || d.Confidence >= 0.9 {
		t.Fatalf("no higher tier: %+v", d)
	}
	ra := New(Config{AllowedModels: []string{"mock-frontier"}})
	if d, _ := ra.Route(Request{AdapterID: "mock", Role: "docs", RiskTier: "T1"}); d.Model != "mock-frontier" {
		t.Fatal("allowlist searches upward")
	}
	rb := New(Config{AllowedModels: []string{"other"}})
	if _, err := rb.Route(Request{AdapterID: "mock", Role: "docs"}); !herr.Is(err, herr.PolicyDeny) {
		t.Fatal("nothing allowed ⇒ deny")
	}
	if _, err := r.Route(Request{AdapterID: "nope"}); err == nil {
		t.Fatal("unknown adapter")
	}
}
