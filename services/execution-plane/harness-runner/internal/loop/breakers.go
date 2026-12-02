package loop

import (
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
)

// BreakerConfig (H6).
type BreakerConfig struct {
	StallTurns         int `json:"stall_turns"`
	FailingCheckStreak int `json:"failing_check_streak"`
	EmptyTurns         int `json:"empty_turns"`
	MaxTurns           int `json:"max_turns"`
}

// DefaultBreakers are the production defaults.
var DefaultBreakers = BreakerConfig{StallTurns: 8, FailingCheckStreak: 4, EmptyTurns: 3, MaxTurns: 60}

// BreakerTrip describes a tripped breaker.
type BreakerTrip struct {
	Kind   string `json:"kind"` // stall | failing_check_streak | empty_turns | loop_cap
	Reason string `json:"reason"`
}

// BreakerState is checkpointed.
type BreakerState struct {
	LastFingerprint string `json:"last_fingerprint,omitempty"`
	HasFingerprint  bool   `json:"has_fingerprint"`
	UnchangedTurns  int    `json:"unchanged_turns"`
	EmptyStreak     int    `json:"empty_streak"`
	FailStreak      int    `json:"fail_streak"`
	Turns           int    `json:"turns"`
	StallSignature  string `json:"stall_signature,omitempty"`
}

// Breakers detect stalls, empty turns, failing-check streaks and the loop cap.
type Breakers struct {
	Cfg   BreakerConfig
	State BreakerState
}

func nonEmpty(evs []adapters.Event) bool {
	for _, e := range evs {
		switch e.Type {
		case adapters.EvText:
			if strings.TrimSpace(e.Delta) != "" {
				return true
			}
		case adapters.EvToolCallRequest, adapters.EvFileWrite, adapters.EvCompletionClaim, adapters.EvNeedsInput, adapters.EvError:
			return true
		}
	}
	return false
}

// ObserveTurn updates the breakers with one turn; returns a trip if any fires.
// Stall fingerprint = workspace fingerprint unchanged (no completion claim) for N consecutive turns.
func (b *Breakers) ObserveTurn(evs []adapters.Event, fingerprint string) *BreakerTrip {
	s := &b.State
	s.Turns++
	if nonEmpty(evs) {
		s.EmptyStreak = 0
	} else {
		s.EmptyStreak++
	}
	claimed := false
	for _, e := range evs {
		if e.Type == adapters.EvCompletionClaim {
			claimed = true
		}
	}
	if s.HasFingerprint && s.LastFingerprint == fingerprint && !claimed {
		s.UnchangedTurns++
	} else {
		s.UnchangedTurns = 0
	}
	s.LastFingerprint, s.HasFingerprint = fingerprint, true
	if b.Cfg.EmptyTurns > 0 && s.EmptyStreak >= b.Cfg.EmptyTurns {
		return &BreakerTrip{"empty_turns", fmt.Sprintf("%d consecutive empty turns", s.EmptyStreak)}
	}
	if b.Cfg.StallTurns > 0 && s.UnchangedTurns >= b.Cfg.StallTurns {
		return &BreakerTrip{"stall", fmt.Sprintf("workspace fingerprint unchanged for %d turns (no progress)", s.UnchangedTurns)}
	}
	if b.Cfg.MaxTurns > 0 && s.Turns >= b.Cfg.MaxTurns {
		return &BreakerTrip{"loop_cap", fmt.Sprintf("loop cap of %d turns reached", b.Cfg.MaxTurns)}
	}
	return nil
}

// ObserveCheck records a check/gate outcome.
func (b *Breakers) ObserveCheck(passed bool) *BreakerTrip {
	if passed {
		b.State.FailStreak = 0
	} else {
		b.State.FailStreak++
	}
	if b.Cfg.FailingCheckStreak > 0 && b.State.FailStreak >= b.Cfg.FailingCheckStreak {
		return &BreakerTrip{"failing_check_streak", fmt.Sprintf("%d consecutive failing checks", b.State.FailStreak)}
	}
	return nil
}

// ---------------------------------------------------------------- budget

// Budget dimensions.
const (
	DimTokens    = "tokens"
	DimUSD       = "usd"
	DimToolCalls = "tool_calls"
	DimWallClock = "wall_clock_sec"
)

var dims = []string{DimTokens, DimUSD, DimToolCalls, DimWallClock}

// BudgetUsage is spent so far.
type BudgetUsage struct {
	Tokens       int64   `json:"tokens"`
	TokensIn     int64   `json:"tokens_in"`
	TokensOut    int64   `json:"tokens_out"`
	USD          float64 `json:"usd"`
	ToolCalls    int64   `json:"tool_calls"`
	WallClockSec int64   `json:"wall_clock_sec"`
}

// BudgetLimits (0 = unlimited for that dimension).
type BudgetLimits struct {
	Tokens       int64   `json:"tokens"`
	USD          float64 `json:"usd"`
	ToolCalls    int64   `json:"tool_calls"`
	WallClockSec int64   `json:"wall_clock_sec"`
}

// BudgetState is checkpointed.
type BudgetState struct {
	Limits     BudgetLimits `json:"limits"`
	Usage      BudgetUsage  `json:"usage"`
	Asked      []string     `json:"asked"`
	// Raised: dimensions an extension was requested for since their last extension (an exhausted dimension of a
	// native CLI is asked once before it escalates).
	Raised     []string     `json:"raised,omitempty"`
	PriorWall  int64        `json:"prior_wall"`
	SegStarted time.Time    `json:"seg_started"`
}

// BudgetStatus kinds.
const (
	BudgetOK        = "ok"
	BudgetAsk       = "ask"
	BudgetExhausted = "exhausted"
)

// BudgetStatus of the budget.
type BudgetStatus struct {
	Kind      string  `json:"kind"`
	Dimension string  `json:"dimension,omitempty"`
	Pct       float64 `json:"pct,omitempty"`
}

// Budget asks once at AskPct (default 80%) per dimension, exhausted at 100%.
type Budget struct {
	State  BudgetState
	AskPct float64
}

// NewBudget starts a budget segment at now.
func NewBudget(l BudgetLimits, now time.Time, askPct float64) *Budget {
	if askPct <= 0 {
		askPct = 0.8
	}
	return &Budget{State: BudgetState{Limits: l, Asked: []string{}, SegStarted: now}, AskPct: askPct}
}

// RestoreBudget continues a checkpointed budget; wall-clock carries over, the new segment starts now.
func RestoreBudget(s BudgetState, now time.Time, askPct float64) *Budget {
	b := NewBudget(s.Limits, now, askPct)
	b.State.Usage, b.State.Asked, b.State.Raised = s.Usage, append([]string{}, s.Asked...), append([]string(nil), s.Raised...)
	b.State.PriorWall = s.Usage.WallClockSec
	return b
}

// AddUsage accounts tokens and cost.
func (b *Budget) AddUsage(in, out int64, usd float64) {
	b.State.Usage.TokensIn += in
	b.State.Usage.TokensOut += out
	b.State.Usage.Tokens += in + out
	b.State.Usage.USD += usd
}

// AddToolCall accounts one tool call.
func (b *Budget) AddToolCall() { b.State.Usage.ToolCalls++ }

// Tick updates wall-clock usage.
func (b *Budget) Tick(now time.Time) {
	d := int64(now.Sub(b.State.SegStarted) / time.Second)
	if d < 0 {
		d = 0
	}
	b.State.Usage.WallClockSec = b.State.PriorWall + d
}

func (b *Budget) pct(d string) (float64, bool) {
	l, u := b.State.Limits, b.State.Usage
	var lim, use float64
	switch d {
	case DimTokens:
		lim, use = float64(l.Tokens), float64(u.Tokens)
	case DimUSD:
		lim, use = l.USD, u.USD
	case DimToolCalls:
		lim, use = float64(l.ToolCalls), float64(u.ToolCalls)
	case DimWallClock:
		lim, use = float64(l.WallClockSec), float64(u.WallClockSec)
	}
	if lim <= 0 {
		return 0, false
	}
	return use / lim, true
}

func (b *Budget) asked(d string) bool {
	for _, x := range b.State.Asked {
		if x == d {
			return true
		}
	}
	return false
}

// Status returns exhausted (any dimension ≥ 100%), ask (first unasked ≥ AskPct) or ok.
func (b *Budget) Status() BudgetStatus {
	ask := BudgetStatus{Kind: BudgetOK}
	for _, d := range dims {
		p, ok := b.pct(d)
		if !ok {
			continue
		}
		if p >= 1 {
			return BudgetStatus{BudgetExhausted, d, p}
		}
		if p >= b.AskPct && !b.asked(d) && ask.Kind == BudgetOK {
			ask = BudgetStatus{BudgetAsk, d, p}
		}
	}
	return ask
}

// Raised reports whether an extension was requested for d since its last extension.
func (b *Budget) Raised(d string) bool {
	for _, x := range b.State.Raised {
		if x == d {
			return true
		}
	}
	return false
}

// MarkRaised records an extension request for d.
func (b *Budget) MarkRaised(d string) {
	if !b.Raised(d) {
		b.State.Raised = append(b.State.Raised, d)
	}
}

// MarkAsked records that the dimension was resolved for this threshold.
func (b *Budget) MarkAsked(d string) {
	if !b.asked(d) {
		b.State.Asked = append(b.State.Asked, d)
	}
}

// Extend grows a dimension after an approved extension (factor 1.5).
func (b *Budget) Extend(d string, factor float64) {
	if factor <= 1 {
		factor = 1.5
	}
	l := &b.State.Limits
	switch d {
	case DimTokens:
		l.Tokens = int64(math.Ceil(float64(l.Tokens) * factor))
	case DimUSD:
		l.USD = math.Round(l.USD*factor*100) / 100
	case DimToolCalls:
		l.ToolCalls = int64(math.Ceil(float64(l.ToolCalls) * factor))
	case DimWallClock:
		l.WallClockSec = int64(math.Ceil(float64(l.WallClockSec) * factor))
	}
	var keep []string
	for _, x := range b.State.Asked {
		if x != d {
			keep = append(keep, x)
		}
	}
	b.State.Asked = append([]string{}, keep...)
	var raised []string
	for _, x := range b.State.Raised {
		if x != d {
			raised = append(raised, x)
		}
	}
	b.State.Raised = raised
}
