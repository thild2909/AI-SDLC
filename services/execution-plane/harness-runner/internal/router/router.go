// Package router is the explainable rule-based Model Router (docs/03 §7.1 #3, OM6):
// role, risk tier, task size and prior failures ⇒ tier (fast | balanced | frontier) ⇒ model per adapter.
package router

import (
	"fmt"
	"math"
	"slices"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// Tier of model capability.
type Tier string

const (
	Fast     Tier = "fast"
	Balanced Tier = "balanced"
	Frontier Tier = "frontier"
)

var tiers = []Tier{Fast, Balanced, Frontier}

func idx(t Tier) int {
	for i, x := range tiers {
		if x == t {
			return i
		}
	}
	return 1
}
func up(t Tier) Tier   { return tiers[min(len(tiers)-1, idx(t)+1)] }
func down(t Tier) Tier { return tiers[max(0, idx(t)-1)] }

// RoleBaseTier is the default tier per role.
var RoleBaseTier = map[string]Tier{
	"product": Balanced, "ba": Balanced, "architect": Frontier, "planner": Balanced, "developer": Balanced,
	"qa": Balanced, "security": Frontier, "devops": Balanced, "reviewer": Frontier, "verifier": Frontier, "designer": Frontier,
	"database": Frontier, "frontend": Balanced, "backend": Balanced, "monitoring": Frontier,
	"ai_engineer": Frontier, "integration": Balanced, "compliance": Frontier, "test_planner": Balanced, "estimator": Balanced,
	"supervisor": Frontier, "docs": Fast, "release": Fast, "orchestrator": Balanced,
}

// CriticalRoles are never downgraded for cost.
var CriticalRoles = map[string]bool{"architect": true, "security": true, "reviewer": true, "verifier": true}

// DefaultModels per adapter (typed defaults; overridable via config).
var DefaultModels = map[string]map[Tier]string{
	"claude-code": {Fast: "claude-haiku-5-5", Balanced: "claude-sonnet-5-5", Frontier: "claude-opus-5-5"},
	"codex":       {Fast: "gpt-5-codex-mini", Balanced: "gpt-5-codex", Frontier: "gpt-5-codex-high"},
	"mock":        {Fast: "mock-fast", Balanced: "mock-balanced", Frontier: "mock-frontier"},
}

// Config of the router.
type Config struct {
	Models            map[string]map[Tier]string
	AllowedModels     []string // tenant data-policy allowlist (empty = all)
	LargeTaskTokens   int64
	LargeTaskAC       int
	LargeOwnershipLen int
	// CostAware enables the cost/quality selection for every tenant (adopted weights may enable it per tenant).
	CostAware bool
	// ModelSource / WeightsSource feed the catalog (Refresh); nil ⇒ static tables only.
	ModelSource   ModelSource
	WeightsSource WeightsSource
	RefreshTTL    time.Duration
	Now           func() time.Time
}

// Request to route.
type Request struct {
	AdapterID     string
	Role          string
	RiskTier      string // T0..T4
	BudgetTokens  int64
	AcceptanceN   int
	OwnershipN    int
	PriorFailures []string // failure classes
	Hint          Tier
	ForceEscalate bool
	// TenantID selects the tenant's adopted router weights.
	TenantID string
	// Exclude: models that must not be chosen (e.g. the primary model of an ensemble second opinion).
	Exclude []string
	// Pin (benchmark model comparison, StartTaskRequest.model_pin): wins over rule + cost-aware routing, never over
	// the tenant allowlist; nil = route normally.
	Pin *Pin
}

// Pin fixes the tier and/or model of a task.
type Pin struct {
	Tier  Tier   `json:"tier,omitempty"`
	Model string `json:"model,omitempty"`
}

// ValidTier reports whether t is a known tier.
func ValidTier(t Tier) bool { return t == Fast || t == Balanced || t == Frontier }

// Decision is explainable.
type Decision struct {
	Tier       Tier     `json:"tier"`
	Model      string   `json:"model"`
	AdapterID  string   `json:"adapter_id"`
	Confidence float64  `json:"confidence"`
	Reasons    []string `json:"reasons"`
	Escalated  bool     `json:"escalated"`
	// Cost/quality data of the chosen model (zero when unknown).
	Quality        float64 `json:"quality,omitempty"`
	QualityBar     float64 `json:"quality_bar,omitempty"`
	PricePer1M     float64 `json:"price_per_1m,omitempty"`
	ContextWindow  int     `json:"context_window,omitempty"`
	WeightsVersion int     `json:"weights_version,omitempty"`
	CostAware      bool    `json:"cost_aware,omitempty"`
}

// Router routes requests (safe for concurrent use).
type Router struct {
	cfg Config
	cat catalog
}

// New creates a router (nil models ⇒ defaults).
func New(cfg Config) *Router {
	if cfg.Models == nil {
		cfg.Models = DefaultModels
	}
	if cfg.LargeTaskTokens == 0 {
		cfg.LargeTaskTokens = 2_000_000
	}
	if cfg.LargeTaskAC == 0 {
		cfg.LargeTaskAC = 6
	}
	if cfg.LargeOwnershipLen == 0 {
		cfg.LargeOwnershipLen = 10
	}
	return &Router{cfg: cfg}
}

// Route returns the routing decision.
func (r *Router) Route(q Request) (Decision, error) {
	table, ok := r.cfg.Models[q.AdapterID]
	if !ok {
		return Decision{}, herr.New(herr.BadInput, "no model table configured for adapter %s", q.AdapterID)
	}
	if q.Pin != nil && (q.Pin.Tier != "" || q.Pin.Model != "") {
		return r.routePinned(q, table)
	}
	var reasons []string
	conflicts := 0
	tier, ok := RoleBaseTier[q.Role]
	if !ok {
		tier = Balanced
	}
	reasons = append(reasons, fmt.Sprintf("role %s ⇒ base tier %s", q.Role, tier))
	if q.Hint != "" && q.Hint != tier {
		if CriticalRoles[q.Role] && idx(q.Hint) < idx(tier) {
			reasons = append(reasons, fmt.Sprintf("Agent IR hint %s ignored: %s is never downgraded", q.Hint, q.Role))
			conflicts++
		} else {
			tier = q.Hint
			reasons = append(reasons, "Agent IR hint ⇒ "+string(tier))
		}
	}
	switch {
	case (q.RiskTier == "T3" || q.RiskTier == "T4") && tier != Frontier:
		tier = Frontier
		reasons = append(reasons, "risk "+q.RiskTier+" ⇒ frontier")
	case q.RiskTier == "T2" && tier == Fast:
		tier = Balanced
		reasons = append(reasons, "risk T2 ⇒ at least balanced")
	case q.RiskTier == "T0" && !CriticalRoles[q.Role] && tier != Fast:
		tier = down(tier)
		reasons = append(reasons, "risk T0 ⇒ downgrade to "+string(tier)+" for cost")
	}
	if (q.BudgetTokens >= r.cfg.LargeTaskTokens || q.AcceptanceN >= r.cfg.LargeTaskAC || q.OwnershipN >= r.cfg.LargeOwnershipLen) && tier != Frontier {
		tier = up(tier)
		reasons = append(reasons, "large task (budget/AC/ownership) ⇒ "+string(tier))
	}
	baseline := tier
	modelF, codeF := 0, 0
	for _, f := range q.PriorFailures {
		switch f {
		case "MODEL":
			modelF++
		case "CODE_LOGIC", "CODE_COMPILE", "DEPENDENCY_API":
			codeF++
		}
	}
	if q.ForceEscalate || modelF > 0 {
		tier = up(tier)
		why := fmt.Sprintf("%d MODEL failure(s)", modelF)
		if q.ForceEscalate {
			why = "recovery requested model switch"
		}
		reasons = append(reasons, why+" ⇒ escalate to "+string(tier))
	}
	if codeF >= 2 && tier != Frontier {
		tier = up(tier)
		reasons = append(reasons, fmt.Sprintf("%d repeated code failures ⇒ escalate to %s", codeF, tier))
	}
	if tier == baseline && (q.ForceEscalate || modelF > 0) {
		reasons = append(reasons, "already at highest tier; escalation not possible")
		conflicts++
	}
	escalated := idx(tier) > idx(baseline)

	allowed := map[string]bool{}
	for _, m := range r.cfg.AllowedModels {
		allowed[m] = true
	}
	excluded := map[string]bool{}
	for _, m := range q.Exclude {
		excluded[m] = true
	}
	// data policy: search upward first (never silently weaken), then downward
	order := []Tier{tier}
	for i := idx(tier) + 1; i < len(tiers); i++ {
		order = append(order, tiers[i])
	}
	for i := idx(tier) - 1; i >= 0; i-- {
		order = append(order, tiers[i])
	}
	var chosen Tier
	for _, t := range order {
		if m := table[t]; m != "" && (len(allowed) == 0 || allowed[m]) && !excluded[m] {
			chosen = t
			break
		}
	}
	model := table[chosen]
	// cost/quality: cheapest model meeting the tier's quality bar; never below the rule tier for critical roles,
	// risk-forced tiers (T2+) and escalations
	noDowngrade := CriticalRoles[q.Role] || escalated || q.RiskTier == "T2" || q.RiskTier == "T3" || q.RiskTier == "T4"
	ca := allowed
	if len(excluded) > 0 {
		ca = map[string]bool{}
		for _, m := range r.candidates(q.AdapterID) {
			if (len(allowed) == 0 || allowed[m]) && !excluded[m] {
				ca[m] = true
			}
		}
		if len(ca) == 0 {
			ca = map[string]bool{"<none>": true}
		}
	}
	cc, why, ok := r.costAware(q, tier, noDowngrade, ca)
	if why != "" {
		reasons = append(reasons, why)
	}
	if ok {
		chosen, model = cc.Tier, cc.Model
	}
	if chosen == "" || model == "" {
		return Decision{}, herr.New(herr.PolicyDeny, "no model allowed by tenant data policy for adapter %s", q.AdapterID)
	}
	if !ok && chosen != tier {
		reasons = append(reasons, fmt.Sprintf("tier %s model not allowed by data policy ⇒ %s", tier, chosen))
		conflicts++
	}
	pen := 0.0
	if len(q.PriorFailures) > 0 {
		pen = 0.05
	}
	conf := math.Max(0.3, math.Round((0.9-0.15*float64(conflicts)-pen)*100)/100)
	d := Decision{Tier: chosen, Model: model, AdapterID: q.AdapterID, Confidence: conf, Reasons: reasons, Escalated: escalated, ContextWindow: r.ContextWindow(model)}
	if ok {
		d.CostAware, d.Quality, d.QualityBar = true, cc.Quality, cc.Bar
		if !math.IsInf(cc.Blended, 1) {
			d.PricePer1M = cc.Blended
		}
	}
	if w, found := r.weightsFor(q.TenantID); found {
		d.WeightsVersion = w.Version
	}
	return d, nil
}

// routePinned honours a model / tier pin: the pinned model (or the adapter's model of the pinned tier) is used as is
// — no rule tier, no cost-aware substitution, no fallback to another tier — but the tenant allowlist and exclusions
// still apply (not allowed ⇒ POLICY_DENY, never a silent substitute that would invalidate a comparison).
func (r *Router) routePinned(q Request, table map[Tier]string) (Decision, error) {
	p := q.Pin
	if p.Tier != "" && !ValidTier(p.Tier) {
		return Decision{}, herr.New(herr.BadInput, "unknown pinned tier %q (fast | balanced | frontier)", p.Tier)
	}
	model, tier := p.Model, p.Tier
	if model == "" {
		model = table[tier]
		if model == "" {
			return Decision{}, herr.New(herr.BadInput, "adapter %s has no %s model to pin", q.AdapterID, tier)
		}
	}
	if tier == "" {
		tier = Balanced
		for _, t := range tiers {
			if table[t] == model {
				tier = t
			}
		}
	}
	if len(r.cfg.AllowedModels) > 0 && !slices.Contains(r.cfg.AllowedModels, model) {
		return Decision{}, herr.New(herr.PolicyDeny, "pinned model %s is not allowed by the tenant data policy", model)
	}
	if slices.Contains(q.Exclude, model) {
		return Decision{}, herr.New(herr.PolicyDeny, "pinned model %s is excluded for this request", model)
	}
	d := Decision{Tier: tier, Model: model, AdapterID: q.AdapterID, Confidence: 0.9, ContextWindow: r.ContextWindow(model),
		Reasons: []string{fmt.Sprintf("model pin ⇒ %s (%s); rule and cost-aware routing skipped", model, tier)}}
	if w, found := r.weightsFor(q.TenantID); found {
		d.WeightsVersion = w.Version
	}
	return d, nil
}
