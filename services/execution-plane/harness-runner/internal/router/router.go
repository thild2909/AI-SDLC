// Package router is the explainable rule-based Model Router (docs/03 §7.1 #3, OM6):
// role, risk tier, task size and prior failures ⇒ tier (fast | balanced | frontier) ⇒ model per adapter.
package router

import (
	"fmt"
	"math"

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
	"qa": Balanced, "security": Frontier, "devops": Balanced, "reviewer": Frontier, "verifier": Frontier,
	"docs": Fast, "release": Fast, "orchestrator": Balanced,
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
}

// Decision is explainable.
type Decision struct {
	Tier       Tier     `json:"tier"`
	Model      string   `json:"model"`
	AdapterID  string   `json:"adapter_id"`
	Confidence float64  `json:"confidence"`
	Reasons    []string `json:"reasons"`
	Escalated  bool     `json:"escalated"`
}

// Router routes requests.
type Router struct{ cfg Config }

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
		if m := table[t]; m != "" && (len(allowed) == 0 || allowed[m]) {
			chosen = t
			break
		}
	}
	if chosen == "" {
		return Decision{}, herr.New(herr.PolicyDeny, "no model allowed by tenant data policy for adapter %s", q.AdapterID)
	}
	if chosen != tier {
		reasons = append(reasons, fmt.Sprintf("tier %s model not allowed by data policy ⇒ %s", tier, chosen))
		conflicts++
	}
	pen := 0.0
	if len(q.PriorFailures) > 0 {
		pen = 0.05
	}
	conf := math.Max(0.3, math.Round((0.9-0.15*float64(conflicts)-pen)*100)/100)
	return Decision{Tier: chosen, Model: table[chosen], AdapterID: q.AdapterID, Confidence: conf, Reasons: reasons, Escalated: escalated}, nil
}
