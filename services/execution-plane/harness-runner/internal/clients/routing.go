package clients

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"google.golang.org/grpc"
)

// ---------------------------------------------------------------- model catalog (Model Gateway admin API)

// ModelGatewayCatalog implements router.ModelSource from the Model Gateway admin API (service token only; see
// services/intelligence/model-gateway README): GET /admin/models/scores (price, tiers, configured, measured quality —
// tenant score before global) and GET /admin/deployments (context window, breaker health). Deployments of the same
// logical model are merged (lowest price, best health). Either endpoint may be missing (older gateway): the other
// still feeds the catalog. Adopted router weights' quality (Loop C) takes precedence over the gateway's score.
type ModelGatewayCatalog struct {
	BaseURL string // e.g. http://localhost:4000
	Token   string // a service token of MSN_MODEL_GATEWAY_SERVICE_TOKENS
	// AdapterOfProvider maps provider_kind → adapter able to run that vendor's models (default anthropic → claude-code,
	// openai → codex). Models of an unmapped provider only enrich the adapters' own tier tables.
	AdapterOfProvider map[string]string
	HTTP              *http.Client
	// Suite and SinceHours select the quality scores (empty / 0 ⇒ gateway defaults).
	Suite      string
	SinceHours int
}

type gwScore struct {
	Model        string   `json:"model"`
	LogicalModel string   `json:"logical_model"`
	Provider     string   `json:"provider"`
	Tiers        []string `json:"tiers"`
	Configured   *bool    `json:"configured"`
	Price        *struct {
		In  float64 `json:"input_per_1m"`
		Out float64 `json:"output_per_1m"`
	} `json:"price"`
	Quality *struct {
		Score float64 `json:"score"`
	} `json:"quality"`
}

type gwDeployment struct {
	ID           string   `json:"id"`
	ProviderKind string   `json:"provider_kind"`
	Model        string   `json:"model"`
	LogicalModel string   `json:"logical_model"`
	Tiers        []string `json:"tiers"`
	Context      *int     `json:"context_window"`
	Price        *struct {
		In  float64 `json:"input_per_1m"`
		Out float64 `json:"output_per_1m"`
	} `json:"price"`
	Health struct {
		Status string `json:"status"`
	} `json:"health"`
	Posture *int `json:"posture"`
}

var healthRank = map[string]int{"healthy": 3, "degraded": 2, "down": 1, "unconfigured": 0}

// Models implements router.ModelSource.
func (g ModelGatewayCatalog) Models(ctx context.Context) ([]router.ModelInfo, error) {
	if g.BaseURL == "" {
		return nil, nil
	}
	var deps struct {
		Deployments []gwDeployment `json:"deployments"`
	}
	var scores struct {
		Models []gwScore `json:"models"`
	}
	q := url.Values{}
	if g.Suite != "" {
		q.Set("suite", g.Suite)
	}
	if g.SinceHours > 0 {
		q.Set("since_hours", strconv.Itoa(g.SinceHours))
	}
	sp := "/admin/models/scores"
	if len(q) > 0 {
		sp += "?" + q.Encode()
	}
	errD := g.get(ctx, "/admin/deployments", &deps)
	errS := g.get(ctx, sp, &scores)
	if errD != nil && errS != nil {
		return nil, errors.Join(errD, errS)
	}
	return MergeCatalog(deps.Deployments, scores.Models, g.AdapterOfProvider), nil
}

func (g ModelGatewayCatalog) get(ctx context.Context, path string, into any) error {
	hc := g.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(g.BaseURL, "/")+path, nil)
	if err != nil {
		return err
	}
	if g.Token != "" {
		req.Header.Set("Authorization", "Bearer "+g.Token)
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("model gateway %s: HTTP %d: %s", path, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	if err := json.Unmarshal(body, into); err != nil {
		return fmt.Errorf("model gateway %s: %w", path, err)
	}
	return nil
}

// MergeCatalog merges deployments (health, context window) with quality scores (price, tiers, quality). A model the
// scores list as not configured is reported "unconfigured" (never routed by the cost-aware path).
func MergeCatalog(ds []gwDeployment, ss []gwScore, adapterOf map[string]string) []router.ModelInfo {
	for _, s := range ss {
		d := gwDeployment{ProviderKind: s.Provider, Model: s.Model, LogicalModel: s.LogicalModel, Tiers: s.Tiers, Price: s.Price}
		if s.Configured != nil && !*s.Configured {
			d.Health.Status = "unconfigured"
		}
		ds = append(ds, d)
	}
	out := MergeDeployments(ds, adapterOf)
	idx := map[string]int{}
	for i, m := range out {
		idx[m.Model] = i
	}
	for _, s := range ss {
		if s.Quality == nil || s.Quality.Score <= 0 {
			continue
		}
		name := s.LogicalModel
		if name == "" {
			name = s.Model
		}
		if i, ok := idx[name]; ok && s.Quality.Score > out[i].Quality {
			out[i].Quality = s.Quality.Score
		}
	}
	return out
}

// MergeDeployments folds gateway deployments into one ModelInfo per model name (logical model, else model id).
func MergeDeployments(ds []gwDeployment, adapterOf map[string]string) []router.ModelInfo {
	if adapterOf == nil {
		adapterOf = map[string]string{"anthropic": "claude-code", "openai": "codex"}
	}
	byName := map[string]*router.ModelInfo{}
	var order []string
	for _, d := range ds {
		name := d.LogicalModel
		if name == "" {
			name = d.Model
		}
		if name == "" {
			continue
		}
		m := byName[name]
		if m == nil {
			m = &router.ModelInfo{Model: name, Health: d.Health.Status}
			byName[name] = m
			order = append(order, name)
		}
		if healthRank[d.Health.Status] > healthRank[m.Health] {
			m.Health = d.Health.Status
		}
		// the weakest deployment the gateway may serve the model from bounds its posture
		if d.Posture != nil && (m.Posture == nil || *d.Posture < *m.Posture) {
			p := *d.Posture
			m.Posture = &p
		}
		if d.Context != nil && *d.Context > m.ContextWindow {
			m.ContextWindow = *d.Context
		}
		if d.Price != nil {
			blend := d.Price.In + d.Price.Out
			if !m.Priced || blend < m.InPer1M+m.OutPer1M {
				m.InPer1M, m.OutPer1M, m.Priced = d.Price.In, d.Price.Out, true
			}
		}
		for _, t := range d.Tiers {
			switch router.Tier(t) {
			case router.Fast, router.Balanced, router.Frontier:
				if m.Tier == "" {
					m.Tier = router.Tier(t)
				}
			}
		}
		if a := adapterOf[d.ProviderKind]; a != "" && m.Adapter == "" {
			m.Adapter = a
		}
	}
	out := make([]router.ModelInfo, 0, len(order))
	for _, n := range order {
		out = append(out, *byName[n])
	}
	return out
}

// ---------------------------------------------------------------- adopted router weights (Loop C)

// parseRouterWeightsV1 reads the Loop C model-comparison payload (msn_ai.evaluation.compare.router_weights_payload):
// {"schema":"router-weights@1","weights":{role:{category:[{pin,success_rate,cost_per_verified_usd,…}]}}}. The harness
// has no task category: a role's pins are merged over its categories (best success per pin), ranked by success then
// cost; success rates also feed the cost-aware quality of pinned models.
func parseRouterWeightsV1(p map[string]any) (router.Weights, error) {
	roles, ok := p["weights"].(map[string]any)
	if !ok {
		return router.Weights{}, fmt.Errorf("router-weights@1: weights must be an object")
	}
	w := router.Weights{RolePins: map[string][]router.RolePin{}, Quality: map[string]float64{}}
	for role, cv := range roles {
		cats, ok := cv.(map[string]any)
		if !ok {
			return router.Weights{}, fmt.Errorf("router-weights@1: weights.%s must be an object", role)
		}
		best := map[string]router.RolePin{}
		for _, rv := range cats {
			rows, _ := rv.([]any)
			for _, x := range rows {
				m, _ := x.(map[string]any)
				pin, _ := m["pin"].(string)
				sr, _ := m["success_rate"].(float64)
				if pin == "" || sr < 0 || sr > 1 {
					return router.Weights{}, fmt.Errorf("router-weights@1: invalid pin row for role %s", role)
				}
				rp := router.RolePin{Pin: pin, SuccessRate: sr}
				if c, ok := m["cost_per_verified_usd"].(float64); ok {
					rp.CostPerVerified = &c
				}
				if cur, ok := best[pin]; !ok || rp.SuccessRate > cur.SuccessRate {
					best[pin] = rp
				}
				if sr > w.Quality[pin] {
					w.Quality[pin] = sr
				}
			}
		}
		pins := make([]router.RolePin, 0, len(best))
		for _, rp := range best {
			pins = append(pins, rp)
		}
		sort.Slice(pins, func(i, k int) bool {
			a, b := pins[i], pins[k]
			if a.SuccessRate != b.SuccessRate {
				return a.SuccessRate > b.SuccessRate
			}
			ca, cb := math.Inf(1), math.Inf(1)
			if a.CostPerVerified != nil {
				ca = *a.CostPerVerified
			}
			if b.CostPerVerified != nil {
				cb = *b.CostPerVerified
			}
			if ca != cb {
				return ca < cb
			}
			return a.Pin < b.Pin
		})
		if len(pins) > 0 {
			w.RolePins[role] = pins
		}
	}
	w.CostAware = len(w.RolePins) > 0
	return w, nil
}

// AdoptionGetter is the AI service AdoptionService (generated client satisfies it).
type AdoptionGetter interface {
	GetActive(ctx context.Context, in *aiv1.ActiveAdoptionRequest, opts ...grpc.CallOption) (*aiv1.ActiveAdoption, error)
}

// AdoptedRouterWeights reads the ACTIVE adopted Loop C payload of target router_weights:<Name> (only candidates that
// passed shadow → sealed held-out benchmark → owner approval are ever adopted) and implements router.WeightsSource.
//
// Payload (JSON): {"cost_aware": bool, "quality_bar": {"fast": .55, "balanced": .72, "frontier": .85},
// "quality": {"<model>": 0..1 held-out quality}, "output_share": .25}.
type AdoptedRouterWeights struct {
	C       AdoptionGetter
	Name    string // default "default"
	Timeout time.Duration
}

// RouterWeights implements router.WeightsSource.
func (a AdoptedRouterWeights) RouterWeights(ctx context.Context, tenantID string) (router.Weights, bool, error) {
	if a.C == nil {
		return router.Weights{}, false, nil
	}
	name := a.Name
	if name == "" {
		name = "default"
	}
	r, err := call(ctx, a.Timeout, a.C.GetActive, &aiv1.ActiveAdoptionRequest{Scope: &commonv1.TenantScope{TenantId: tenantID}, Target: "router_weights:" + name})
	if err != nil {
		return router.Weights{}, false, err
	}
	if !r.GetFound() || r.GetPayload() == nil {
		return router.Weights{}, false, nil
	}
	w, err := ParseRouterWeights(r.GetPayload().AsMap())
	if err != nil {
		return router.Weights{}, false, fmt.Errorf("adopted router weights v%d: %w", r.GetVersion(), err)
	}
	w.Version = int(r.GetVersion())
	return w, true, nil
}

// ParseRouterWeights validates a router-weights payload (bars and qualities in [0,1]).
func ParseRouterWeights(p map[string]any) (router.Weights, error) {
	if p["schema"] == "router-weights@1" {
		return parseRouterWeightsV1(p)
	}
	b, err := json.Marshal(p)
	if err != nil {
		return router.Weights{}, err
	}
	var w router.Weights
	if err := json.Unmarshal(b, &w); err != nil {
		return router.Weights{}, err
	}
	for t, v := range w.QualityBar {
		if t != router.Fast && t != router.Balanced && t != router.Frontier {
			return router.Weights{}, fmt.Errorf("unknown tier %q in quality_bar", t)
		}
		if v < 0 || v > 1 {
			return router.Weights{}, fmt.Errorf("quality_bar[%s]=%v outside [0,1]", t, v)
		}
	}
	for m, v := range w.Quality {
		if v < 0 || v > 1 {
			return router.Weights{}, fmt.Errorf("quality[%s]=%v outside [0,1]", m, v)
		}
	}
	if w.OutputShare < 0 || w.OutputShare >= 1 {
		return router.Weights{}, fmt.Errorf("output_share %v outside [0,1)", w.OutputShare)
	}
	return w, nil
}
