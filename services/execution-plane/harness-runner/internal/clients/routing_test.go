package clients

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/structpb"
)

func TestModelGatewayCatalogMergesDeployments(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/admin/deployments" || r.Header.Get("Authorization") != "Bearer svc" {
			http.Error(w, "nope", http.StatusForbidden)
			return
		}
		_, _ = w.Write([]byte(`{"deployments":[
		 {"id":"a1","provider_kind":"anthropic","model":"anthropic/claude-sonnet-5-5","logical_model":"claude-sonnet-5-5","tiers":["balanced","default"],
		  "context_window":200000,"price":{"input_per_1m":3,"output_per_1m":15},"health":{"status":"down"}},
		 {"id":"a2","provider_kind":"bedrock","model":"bedrock/sonnet","logical_model":"claude-sonnet-5-5","tiers":["balanced"],
		  "context_window":200000,"price":{"input_per_1m":2.5,"output_per_1m":12},"health":{"status":"healthy"}},
		 {"id":"o1","provider_kind":"openai","model":"gpt-5-codex","logical_model":null,"tiers":[],"price":null,"health":{"status":"degraded"}}
		]}`))
	}))
	defer srv.Close()
	ms, err := ModelGatewayCatalog{BaseURL: srv.URL, Token: "svc"}.Models(context.Background())
	if err != nil || len(ms) != 2 {
		t.Fatalf("%+v %v", ms, err)
	}
	s := ms[0]
	if s.Model != "claude-sonnet-5-5" || s.Health != "healthy" || s.InPer1M != 2.5 || !s.Priced || s.Tier != router.Balanced || s.Adapter != "claude-code" || s.ContextWindow != 200000 {
		t.Fatalf("merge: %+v", s)
	}
	if c := ms[1]; c.Model != "gpt-5-codex" || c.Priced || c.Adapter != "codex" || c.Health != "degraded" {
		t.Fatalf("%+v", c)
	}
	if _, err := (ModelGatewayCatalog{BaseURL: srv.URL, Token: "bad"}).Models(context.Background()); err == nil {
		t.Fatal("HTTP error must surface")
	}
}

func TestModelGatewayCatalogMergesScores(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Header.Get("Authorization") != "Bearer svc":
			http.Error(w, "nope", http.StatusForbidden)
		case r.URL.Path == "/admin/deployments":
			_, _ = w.Write([]byte(`{"deployments":[{"id":"a1","provider_kind":"anthropic","model":"anthropic/claude-haiku-5","logical_model":"claude-haiku-5",
			  "tiers":["fast"],"context_window":200000,"price":{"input_per_1m":1,"output_per_1m":5},"health":{"status":"healthy"}}]}`))
		case r.URL.Path == "/admin/models/scores":
			if r.URL.Query().Get("suite") != "swe" {
				t.Errorf("suite not forwarded: %s", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte(`{"models":[
			 {"model":"anthropic/claude-haiku-5","logical_model":"claude-haiku-5","provider":"anthropic","tiers":["fast"],"configured":true,
			  "price":{"input_per_1m":0.8,"output_per_1m":4},"quality":{"score":0.61,"suite":"swe"}},
			 {"model":"openai/gpt-5-mini","logical_model":"gpt-5-mini","provider":"openai","tiers":["fast"],"configured":false,
			  "price":{"input_per_1m":0.25,"output_per_1m":2},"quality":{"score":0.7}}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	ms, err := ModelGatewayCatalog{BaseURL: srv.URL, Token: "svc", Suite: "swe"}.Models(context.Background())
	if err != nil || len(ms) != 2 {
		t.Fatalf("%+v %v", ms, err)
	}
	if h := ms[0]; h.Quality != 0.61 || h.InPer1M != 0.8 || h.Health != "healthy" || h.ContextWindow != 200000 {
		t.Fatalf("scores + deployments merge: %+v", h)
	}
	if m := ms[1]; m.Health != "unconfigured" || m.Adapter != "codex" || m.Quality != 0.7 {
		t.Fatalf("not configured ⇒ unconfigured: %+v", m)
	}
}

type fakeAdoption struct{ p map[string]any }

func (f fakeAdoption) GetActive(_ context.Context, in *aiv1.ActiveAdoptionRequest, _ ...grpc.CallOption) (*aiv1.ActiveAdoption, error) {
	if f.p == nil || in.Target != "router_weights:default" || in.GetScope().GetTenantId() != "t1" {
		return &aiv1.ActiveAdoption{Found: false}, nil
	}
	s, _ := structpb.NewStruct(f.p)
	return &aiv1.ActiveAdoption{Found: true, Version: 4, Target: in.Target, Payload: s}, nil
}

func TestAdoptedRouterWeights(t *testing.T) {
	a := AdoptedRouterWeights{C: fakeAdoption{p: map[string]any{"cost_aware": true, "quality_bar": map[string]any{"balanced": 0.7}, "quality": map[string]any{"m": 0.8}}}}
	w, found, err := a.RouterWeights(context.Background(), "t1")
	if err != nil || !found || w.Version != 4 || !w.CostAware || w.QualityBar[router.Balanced] != 0.7 || w.Quality["m"] != 0.8 {
		t.Fatalf("%+v %v %v", w, found, err)
	}
	if _, found, _ := a.RouterWeights(context.Background(), "other"); found {
		t.Fatal("not adopted ⇒ baseline")
	}
	bad := AdoptedRouterWeights{C: fakeAdoption{p: map[string]any{"quality_bar": map[string]any{"ultra": 0.7}}}}
	if _, _, err := bad.RouterWeights(context.Background(), "t1"); err == nil {
		t.Fatal("invalid payload must be refused")
	}
	if _, err := ParseRouterWeights(map[string]any{"quality": map[string]any{"m": 1.5}}); err == nil {
		t.Fatal("quality outside [0,1]")
	}
}

func TestParseRouterWeightsV1(t *testing.T) {
	w, err := ParseRouterWeights(map[string]any{"schema": "router-weights@1", "weights": map[string]any{
		"developer": map[string]any{
			"feature": []any{map[string]any{"pin": "claude-code/frontier", "success_rate": 0.9, "cost_per_verified_usd": 2.0}, map[string]any{"pin": "codex/gpt-5-codex", "success_rate": 0.9, "cost_per_verified_usd": 1.0}},
			"bugfix":  []any{map[string]any{"pin": "claude-code/frontier", "success_rate": 0.95}},
		}}})
	if err != nil || !w.CostAware {
		t.Fatalf("%+v %v", w, err)
	}
	p := w.RolePins["developer"]
	if len(p) != 2 || p[0].Pin != "claude-code/frontier" || p[0].SuccessRate != 0.95 || p[1].Pin != "codex/gpt-5-codex" {
		t.Fatalf("merged over categories, ranked by success then cost: %+v", p)
	}
	if _, err := ParseRouterWeights(map[string]any{"schema": "router-weights@1", "weights": map[string]any{"qa": map[string]any{"x": []any{map[string]any{"pin": "a", "success_rate": 2.0}}}}}); err == nil {
		t.Fatal("success rate outside [0,1] must be refused")
	}
}
