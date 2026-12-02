package router

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func priced(model string, tier Tier, in, out, q float64) ModelInfo {
	return ModelInfo{Model: model, Adapter: "mock", Tier: tier, InPer1M: in, OutPer1M: out, Priced: true, Quality: q, Health: "healthy", ContextWindow: 100_000}
}

func costRouter(w Weights) *Router {
	r := New(Config{CostAware: true})
	r.SetModels([]ModelInfo{priced("mock-fast", Fast, 0.5, 2, 0.75), priced("mock-balanced", Balanced, 3, 15, 0.80), priced("mock-frontier", Frontier, 15, 75, 0.92)})
	if w.Version > 0 {
		r.SetWeights("t1", w)
	}
	return r
}

func TestCostAwarePicksCheapestModelMeetingTheBar(t *testing.T) {
	r := costRouter(Weights{})
	// developer T1 ⇒ balanced (bar 0.72): mock-fast (0.75) qualifies and is cheapest ⇒ chosen, explained
	d, err := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T1", TenantID: "t1"})
	if err != nil || d.Model != "mock-fast" || !d.CostAware || d.QualityBar != 0.72 || d.Quality != 0.75 || d.PricePer1M <= 0 {
		t.Fatalf("%+v %v", d, err)
	}
	if !strings.Contains(strings.Join(d.Reasons, ";"), "cheapest") {
		t.Fatalf("reason must explain the choice: %v", d.Reasons)
	}
	if d.ContextWindow != 100_000 {
		t.Fatalf("context window from catalog: %d", d.ContextWindow)
	}
}

func TestCostAwareNeverDowngradesCriticalOrHighRisk(t *testing.T) {
	r := costRouter(Weights{})
	// reviewer is critical: frontier tier; frontier bar 0.85 ⇒ only mock-frontier qualifies anyway
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "reviewer", RiskTier: "T1"}); d.Model != "mock-frontier" {
		t.Fatalf("critical: %+v", d)
	}
	// lower the bars so that cheaper models would qualify: still never below the rule tier for critical / T2+
	w := Weights{Version: 3, CostAware: true, QualityBar: map[Tier]float64{Fast: 0.1, Balanced: 0.1, Frontier: 0.1}}
	r = costRouter(w)
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "security", RiskTier: "T1", TenantID: "t1"}); d.Tier != Frontier {
		t.Fatalf("critical role downgraded: %+v", d)
	}
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T2", TenantID: "t1"}); d.Tier != Balanced || d.Model != "mock-balanced" {
		t.Fatalf("T2 must keep at least the rule tier: %+v", d)
	}
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T1", TenantID: "t1", PriorFailures: []string{"MODEL"}}); d.Tier != Frontier || !d.Escalated {
		t.Fatalf("escalation never downgraded: %+v", d)
	}
	// non-critical T1 with low bars ⇒ cheapest model; weights version recorded
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T1", TenantID: "t1"}); d.Model != "mock-fast" || d.WeightsVersion != 3 {
		t.Fatalf("%+v", d)
	}
}

func TestCostAwareFallsBackAndSkipsUnhealthyAndUnknownQuality(t *testing.T) {
	r := New(Config{CostAware: true})
	down := priced("mock-fast", Fast, 0.5, 2, 0.99)
	down.Health = "down"
	unknown := priced("mock-balanced", Balanced, 1, 2, 0)
	r.SetModels([]ModelInfo{down, unknown, priced("mock-frontier", Frontier, 15, 75, 0.95)})
	// developer T1 balanced: fast is down, balanced has unknown quality ⇒ frontier (the only qualifying)
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T1"}); d.Model != "mock-frontier" {
		t.Fatalf("%+v", d)
	}
	// nothing qualifies ⇒ static table with an explanation
	r.SetModels([]ModelInfo{down, unknown})
	d, _ := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T1"})
	if d.Model != "mock-balanced" || d.CostAware || !strings.Contains(strings.Join(d.Reasons, ";"), "static tier table") {
		t.Fatalf("%+v", d)
	}
	// tenant allowlist still applies
	ra := New(Config{CostAware: true, AllowedModels: []string{"mock-frontier"}})
	ra.SetModels([]ModelInfo{priced("mock-fast", Fast, 0.1, 0.1, 0.99), priced("mock-frontier", Frontier, 15, 75, 0.95)})
	if d, _ := ra.Route(Request{AdapterID: "mock", Role: "docs", RiskTier: "T1"}); d.Model != "mock-frontier" {
		t.Fatalf("allowlist: %+v", d)
	}
}

func TestExcludeForSecondOpinion(t *testing.T) {
	r := New(Config{})
	d, err := r.Route(Request{AdapterID: "mock", Role: "verifier", RiskTier: "T3", Exclude: []string{"mock-frontier"}})
	if err != nil || d.Model == "mock-frontier" {
		t.Fatalf("%+v %v", d, err)
	}
}

type fakeModels struct {
	n   int
	err error
}

func (f *fakeModels) Models(context.Context) ([]ModelInfo, error) {
	f.n++
	return []ModelInfo{priced("mock-fast", Fast, 0.5, 2, 0.9)}, f.err
}

type fakeWeights struct{ n int }

func (f *fakeWeights) RouterWeights(_ context.Context, tenant string) (Weights, bool, error) {
	f.n++
	if tenant == "t-none" {
		return Weights{}, false, nil
	}
	return Weights{Version: 7, CostAware: true}, true, nil
}

func TestRefreshUsesTTLAndKeepsLastKnown(t *testing.T) {
	now := time.Unix(1000, 0)
	ms, ws := &fakeModels{}, &fakeWeights{}
	r := New(Config{ModelSource: ms, WeightsSource: ws, RefreshTTL: time.Minute, Now: func() time.Time { return now }})
	if err := r.Refresh(context.Background(), "t1"); err != nil {
		t.Fatal(err)
	}
	_ = r.Refresh(context.Background(), "t1")
	if ms.n != 1 || ws.n != 1 {
		t.Fatalf("TTL cache: models %d weights %d", ms.n, ws.n)
	}
	d, _ := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T1", TenantID: "t1"})
	if d.WeightsVersion != 7 || !d.CostAware || d.Model != "mock-fast" {
		t.Fatalf("tenant weights enable cost-aware routing: %+v", d)
	}
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T1", TenantID: "t-none"}); d.CostAware {
		t.Fatalf("no weights ⇒ static: %+v", d)
	}
	now = now.Add(2 * time.Minute)
	ms.err = errors.New("gateway down")
	if err := r.Refresh(context.Background(), "t1"); err == nil {
		t.Fatal("refresh error must be reported")
	}
	if r.ContextWindow("mock-fast") != 100_000 {
		t.Fatal("last-known catalog kept on error")
	}
}

func TestAdoptedRolePinsWinAndNeverDowngrade(t *testing.T) {
	r := costRouter(Weights{Version: 3, RolePins: map[string][]RolePin{
		"developer": {{Pin: "codex/gpt-5-codex", SuccessRate: 0.95}, {Pin: "mock/mock-frontier", SuccessRate: 0.9}, {Pin: "fast", SuccessRate: 0.8}},
		"qa":        {{Pin: "fast", SuccessRate: 0.85}},
	}})
	// pin of another adapter skipped; next pin is this adapter's frontier model
	d, err := r.Route(Request{AdapterID: "mock", Role: "developer", RiskTier: "T1", TenantID: "t1"})
	if err != nil || d.Model != "mock-frontier" || !strings.Contains(strings.Join(d.Reasons, ";"), "router-weights@1") || d.WeightsVersion != 3 {
		t.Fatalf("%+v %v", d, err)
	}
	// tier pin, allowed for a non-critical low-risk role
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "qa", RiskTier: "T1", TenantID: "t1"}); d.Model != "mock-fast" {
		t.Fatalf("tier pin: %+v", d)
	}
	// high risk: a pin below the static tier is never taken (falls back to cost-aware / table)
	if d, _ := r.Route(Request{AdapterID: "mock", Role: "qa", RiskTier: "T3", TenantID: "t1"}); d.Model == "mock-fast" {
		t.Fatalf("no downgrade at T3: %+v", d)
	}
}
