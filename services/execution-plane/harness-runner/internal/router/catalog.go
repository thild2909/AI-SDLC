package router

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"time"
)

// Cost/quality-aware selection (docs/03 §7.1 #3, Loop C ROUTER_WEIGHTS): the rule-based tier decision stays the
// floor; inside it the router picks the CHEAPEST healthy, tenant-allowed model of the adapter whose benchmark quality
// meets the tier's quality bar. Inputs:
//   - per-model price / context window / health: the Model Gateway admin API (GET /admin/deployments,
//     clients.ModelGatewayCatalog) — refreshed on a TTL, last-known kept on errors;
//   - per-model quality + quality bars: the ADOPTED Loop C router weights of the tenant (AdoptionService.GetActive
//     target "router_weights:default", clients.AdoptedRouterWeights) — only payloads that passed the sealed held-out
//     benchmark and owner approval are ever returned, so the router never learns from an unvetted candidate.
// Invariants: critical roles, risk-forced tiers and escalations never get a model of a LOWER tier than the rules
// decided; a model of unknown quality never qualifies; every choice is explained in Decision.Reasons (journaled with
// the session start / model switch).

// ModelInfo is what the router knows about one model.
type ModelInfo struct {
	Model         string  `json:"model"`
	Adapter       string  `json:"adapter,omitempty"` // adapter able to run it ("" = any adapter whose table lists it)
	Tier          Tier    `json:"tier,omitempty"`
	ContextWindow int     `json:"context_window,omitempty"`
	InPer1M       float64 `json:"input_per_1m,omitempty"`
	OutPer1M      float64 `json:"output_per_1m,omitempty"`
	Priced        bool    `json:"priced,omitempty"`
	Quality       float64 `json:"quality,omitempty"` // 0..1 benchmark quality (0 = unknown)
	Health        string  `json:"health,omitempty"`  // healthy | degraded | down | unconfigured | "" (unknown)
	// Posture is the gateway's data-handling posture rank (higher = stricter); nil = unknown.
	Posture *int `json:"posture,omitempty"`
}

// Weights are the adopted Loop C router weights of a tenant (payload of target router_weights:default).
type Weights struct {
	Version    int                `json:"version"`
	CostAware  bool               `json:"cost_aware"`
	QualityBar map[Tier]float64   `json:"quality_bar,omitempty"`
	Quality    map[string]float64 `json:"quality,omitempty"` // model → held-out benchmark quality
	// OutputShare is the expected output-token share used to blend input/output prices (default 0.25).
	OutputShare float64 `json:"output_share,omitempty"`
	// RolePins (router-weights@1, Loop C model comparison): role → pins (model id, tier, or "adapter/model" label)
	// ranked by verified success, then cost per verified task. The top available pin wins (explained in the reason).
	RolePins map[string][]RolePin `json:"role_pins,omitempty"`
}

// RolePin is one ranked pin of a role.
type RolePin struct {
	Pin             string   `json:"pin"`
	SuccessRate     float64  `json:"success_rate"`
	CostPerVerified *float64 `json:"cost_per_verified_usd,omitempty"`
}

// DefaultQualityBar per tier (used when the weights carry none).
var DefaultQualityBar = map[Tier]float64{Fast: 0.55, Balanced: 0.72, Frontier: 0.85}

// DefaultContextWindows of the default models (tokens). The gateway's context_window overrides them.
var DefaultContextWindows = map[string]int{
	"claude-haiku-5-5": 200_000, "claude-sonnet-5-5": 200_000, "claude-opus-5-5": 200_000,
	"gpt-5-codex-mini": 272_000, "gpt-5-codex": 272_000, "gpt-5-codex-high": 272_000,
	"mock-fast": 64_000, "mock-balanced": 128_000, "mock-frontier": 200_000,
}

// ModelSource lists model price / health / context window (the Model Gateway admin API).
type ModelSource interface {
	Models(ctx context.Context) ([]ModelInfo, error)
}

// WeightsSource returns the tenant's adopted router weights; found=false ⇒ built-in baseline.
type WeightsSource interface {
	RouterWeights(ctx context.Context, tenantID string) (w Weights, found bool, err error)
}

// catalog is the router's refreshable view (guarded by mu).
type catalog struct {
	mu        sync.RWMutex
	info      map[string]ModelInfo
	infoAt    time.Time
	weights   map[string]tenantWeights
	lastError string
}

type tenantWeights struct {
	w     Weights
	found bool
	at    time.Time
}

// SetModels replaces the model catalog (tests / static configuration).
func (r *Router) SetModels(ms []ModelInfo) {
	r.cat.mu.Lock()
	defer r.cat.mu.Unlock()
	r.cat.info = map[string]ModelInfo{}
	for _, m := range ms {
		r.cat.info[m.Model] = m
	}
	r.cat.infoAt = r.now()
}

// SetWeights sets a tenant's router weights ("" = default for every tenant without its own).
func (r *Router) SetWeights(tenantID string, w Weights) {
	r.cat.mu.Lock()
	defer r.cat.mu.Unlock()
	if r.cat.weights == nil {
		r.cat.weights = map[string]tenantWeights{}
	}
	r.cat.weights[tenantID] = tenantWeights{w: w, found: true, at: r.now()}
}

func (r *Router) now() time.Time {
	if r.cfg.Now != nil {
		return r.cfg.Now()
	}
	return time.Now()
}

// Refresh pulls the model catalog and the tenant's weights when stale (TTL). Errors keep the last-known values
// (routing never fails because a price feed is down) and are returned for logging.
func (r *Router) Refresh(ctx context.Context, tenantID string) error {
	var errs []error
	ttl := r.cfg.RefreshTTL
	if ttl <= 0 {
		ttl = time.Minute
	}
	now := r.now()
	if src := r.cfg.ModelSource; src != nil {
		r.cat.mu.RLock()
		stale := r.cat.infoAt.IsZero() || now.Sub(r.cat.infoAt) > ttl
		r.cat.mu.RUnlock()
		if stale {
			ms, err := src.Models(ctx)
			r.cat.mu.Lock()
			if err != nil {
				r.cat.lastError = "model catalog: " + err.Error()
				r.cat.infoAt = now // back off for one TTL
				errs = append(errs, err)
			} else {
				info := map[string]ModelInfo{}
				for _, m := range ms {
					info[m.Model] = m
				}
				r.cat.info, r.cat.infoAt, r.cat.lastError = info, now, ""
			}
			r.cat.mu.Unlock()
		}
	}
	if src := r.cfg.WeightsSource; src != nil && tenantID != "" {
		r.cat.mu.RLock()
		tw, ok := r.cat.weights[tenantID]
		r.cat.mu.RUnlock()
		if !ok || now.Sub(tw.at) > ttl {
			w, found, err := src.RouterWeights(ctx, tenantID)
			r.cat.mu.Lock()
			if r.cat.weights == nil {
				r.cat.weights = map[string]tenantWeights{}
			}
			if err != nil {
				errs = append(errs, err)
				tw.at = now // keep last-known, back off
				r.cat.weights[tenantID] = tw
			} else {
				r.cat.weights[tenantID] = tenantWeights{w: w, found: found, at: now}
			}
			r.cat.mu.Unlock()
		}
	}
	if len(errs) > 0 {
		return fmt.Errorf("router refresh: %v", errs)
	}
	return nil
}

func (r *Router) weightsFor(tenantID string) (Weights, bool) {
	r.cat.mu.RLock()
	defer r.cat.mu.RUnlock()
	if tw, ok := r.cat.weights[tenantID]; ok && tw.found {
		return tw.w, true
	}
	if tw, ok := r.cat.weights[""]; ok && tw.found {
		return tw.w, true
	}
	return Weights{}, false
}

func (r *Router) infoOf(model string) (ModelInfo, bool) {
	r.cat.mu.RLock()
	defer r.cat.mu.RUnlock()
	m, ok := r.cat.info[model]
	return m, ok
}

// Posture of a model (gateway data-handling rank, higher = stricter); false = unknown.
func (r *Router) Posture(model string) (int, bool) {
	if m, ok := r.infoOf(model); ok && m.Posture != nil {
		return *m.Posture, true
	}
	return 0, false
}

// ContextWindow of a model in tokens (gateway catalog, then the defaults); 0 = unknown.
func (r *Router) ContextWindow(model string) int {
	if m, ok := r.infoOf(model); ok && m.ContextWindow > 0 {
		return m.ContextWindow
	}
	return DefaultContextWindows[model]
}

// tierOf a model for an adapter: the adapter's tier table first, then the catalog.
func (r *Router) tierOf(adapter, model string) (Tier, bool) {
	for _, t := range tiers {
		if r.cfg.Models[adapter][t] == model {
			return t, true
		}
	}
	if m, ok := r.infoOf(model); ok && m.Tier != "" {
		return m.Tier, true
	}
	return "", false
}

// candidates of an adapter: every model of its tier table + catalog models declared for the adapter (sorted).
func (r *Router) candidates(adapter string) []string {
	set := map[string]bool{}
	for _, m := range r.cfg.Models[adapter] {
		if m != "" {
			set[m] = true
		}
	}
	r.cat.mu.RLock()
	for _, m := range r.cat.info {
		if m.Adapter == adapter && m.Tier != "" {
			set[m.Model] = true
		}
	}
	r.cat.mu.RUnlock()
	out := make([]string, 0, len(set))
	for m := range set {
		out = append(out, m)
	}
	sort.Strings(out)
	return out
}

// costChoice is the outcome of the cost/quality selection.
type costChoice struct {
	Model      string
	Tier       Tier
	Quality    float64
	Bar        float64
	Blended    float64
	Considered int
	Qualifying []string
}

// pinned resolves the highest-ranked adopted pin of the role to an available model of the adapter.
func (r *Router) pinned(q Request, w Weights, tier Tier, noDowngrade bool, allowed map[string]bool) (costChoice, string, bool) {
	pins := w.RolePins[q.Role]
	if len(pins) == 0 {
		return costChoice{}, "", false
	}
	cands := r.candidates(q.AdapterID)
	for _, p := range pins {
		label := strings.TrimSpace(p.Pin)
		if i := strings.LastIndex(label, "/"); i >= 0 {
			if a := label[:i]; a != "" && a != q.AdapterID && !strings.Contains(a, "/") {
				continue // pinned to another adapter
			}
			label = label[i+1:]
		}
		for _, m := range cands {
			mt, ok := r.tierOf(q.AdapterID, m)
			if !ok || (m != label && string(mt) != label) {
				continue
			}
			if (len(allowed) > 0 && !allowed[m]) || (noDowngrade && idx(mt) < idx(tier)) {
				continue
			}
			if info, _ := r.infoOf(m); info.Health == "down" || info.Health == "unconfigured" {
				continue
			}
			return costChoice{Model: m, Tier: mt, Quality: p.SuccessRate, Considered: len(pins)}, fmt.Sprintf(
				"adopted router weights v%d (router-weights@1): role %s → pin %s (verified success %.2f) is the top-ranked available pin of %d", w.Version, q.Role, p.Pin, p.SuccessRate, len(pins)), true
		}
	}
	return costChoice{}, fmt.Sprintf("adopted router weights v%d: no pin of role %s is available for adapter %s", w.Version, q.Role, q.AdapterID), false
}

// costAware picks the adopted role pin, else the cheapest qualifying model; ok=false ⇒ keep the rule-based table
// model (reason says why).
func (r *Router) costAware(q Request, tier Tier, noDowngrade bool, allowed map[string]bool) (costChoice, string, bool) {
	w, found := r.weightsFor(q.TenantID)
	pinWhy := ""
	if found {
		if c, why, ok := r.pinned(q, w, tier, noDowngrade, allowed); ok {
			c.Blended = math.Inf(1)
			if info, _ := r.infoOf(c.Model); info.Priced {
				c.Blended = info.InPer1M*0.75 + info.OutPer1M*0.25
			}
			return c, why, true
		} else {
			pinWhy = why
		}
	}
	c, why, ok := r.costAware2(q, tier, noDowngrade, allowed, w, found)
	if pinWhy != "" {
		why = strings.TrimSpace(pinWhy + "; " + why)
	}
	return c, why, ok
}

func (r *Router) costAware2(q Request, tier Tier, noDowngrade bool, allowed map[string]bool, w Weights, found bool) (costChoice, string, bool) {
	if !r.cfg.CostAware && !(found && w.CostAware) {
		return costChoice{}, "", false
	}
	bar := DefaultQualityBar[tier]
	if v, ok := w.QualityBar[tier]; ok && v > 0 {
		bar = v
	}
	share := w.OutputShare
	if share <= 0 || share >= 1 {
		share = 0.25
	}
	best := costChoice{Bar: bar, Blended: math.Inf(1)}
	cands := r.candidates(q.AdapterID)
	best.Considered = len(cands)
	for _, m := range cands {
		if len(allowed) > 0 && !allowed[m] {
			continue
		}
		mt, ok := r.tierOf(q.AdapterID, m)
		if !ok || (noDowngrade && idx(mt) < idx(tier)) {
			continue
		}
		info, _ := r.infoOf(m)
		if info.Health == "down" || info.Health == "unconfigured" {
			continue
		}
		qual := w.Quality[m]
		if qual == 0 {
			qual = info.Quality
		}
		if qual <= 0 || qual < bar {
			continue // unknown quality never qualifies
		}
		best.Qualifying = append(best.Qualifying, m)
		price := math.Inf(1)
		if info.Priced {
			price = info.InPer1M*(1-share) + info.OutPer1M*share
		}
		better := price < best.Blended || (price == best.Blended && (qual > best.Quality || (qual == best.Quality && (best.Model == "" || m < best.Model))))
		if best.Model == "" || better {
			best.Model, best.Tier, best.Quality, best.Blended = m, mt, qual, price
		}
	}
	src := "built-in bars"
	if found {
		src = fmt.Sprintf("adopted router weights v%d", w.Version)
	}
	if best.Model == "" {
		return best, fmt.Sprintf("cost-aware (%s): no healthy allowed model meets quality bar %.2f for tier %s ⇒ static tier table", src, bar, tier), false
	}
	price := "unpriced"
	if !math.IsInf(best.Blended, 1) {
		price = fmt.Sprintf("$%.2f/1M blended", best.Blended)
	}
	return best, fmt.Sprintf("cost-aware (%s): %s (tier %s, quality %.2f ≥ bar %.2f, %s) is the cheapest of %d qualifying model(s) %v",
		src, best.Model, best.Tier, best.Quality, bar, price, len(best.Qualifying), best.Qualifying), true
}
