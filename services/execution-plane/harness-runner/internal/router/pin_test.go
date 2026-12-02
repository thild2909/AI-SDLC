package router

import (
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

func TestPinWinsOverRuleAndCostAwareRouting(t *testing.T) {
	r := New(Config{CostAware: true})
	// a security role on T4 would route to frontier; the pin keeps the benchmark's model
	d, err := r.Route(Request{AdapterID: "mock", Role: "security", RiskTier: "T4", PriorFailures: []string{"MODEL"}, Pin: &Pin{Tier: Fast}})
	if err != nil {
		t.Fatal(err)
	}
	if d.Tier != Fast || d.Model != DefaultModels["mock"][Fast] || d.Escalated || d.CostAware {
		t.Fatalf("pin not honoured: %+v", d)
	}
	d, err = r.Route(Request{AdapterID: "mock", Role: "developer", Pin: &Pin{Model: DefaultModels["mock"][Frontier]}})
	if err != nil || d.Tier != Frontier || d.Model != DefaultModels["mock"][Frontier] {
		t.Fatalf("model pin: %+v %v", d, err)
	}
}

func TestPinRespectsAllowlistAndValidation(t *testing.T) {
	r := New(Config{AllowedModels: []string{DefaultModels["mock"][Frontier]}})
	if _, err := r.Route(Request{AdapterID: "mock", Role: "developer", Pin: &Pin{Tier: Fast}}); herr.CodeOf(err) != herr.PolicyDeny {
		t.Fatalf("a pinned model outside the allowlist must be denied (no silent substitute): %v", err)
	}
	if _, err := r.Route(Request{AdapterID: "mock", Role: "developer", Pin: &Pin{Tier: "huge"}}); herr.CodeOf(err) != herr.BadInput {
		t.Fatalf("unknown tier: %v", err)
	}
	if _, err := r.Route(Request{AdapterID: "mock", Role: "developer", Pin: &Pin{Tier: Frontier}, Exclude: []string{DefaultModels["mock"][Frontier]}}); herr.CodeOf(err) != herr.PolicyDeny {
		t.Fatalf("excluded pin: %v", err)
	}
	if d, err := r.Route(Request{AdapterID: "mock", Role: "developer", Pin: &Pin{}}); err != nil || d.Model == "" {
		t.Fatalf("an empty pin routes normally: %+v %v", d, err)
	}
}
