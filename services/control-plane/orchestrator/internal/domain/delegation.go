package domain

import (
	"fmt"
	"strings"
)

// Agent self-delegation (docs/03 §5.1): a running agent asks for a sub-task (role, goal, ownership paths, SE class);
// the harness forwards the request, the orchestrator validates it HERE (pure, deterministic — runs inside the
// workflow) and, when valid, adds a child task under the parent in the running plan's execution mirror. The sealed
// plan itself (plan hash, DAG) never changes: delegation is bounded by these limits, project-level re-planning stays
// human-gated, and every accepted / refused request is audited (events + platform task row).

// DelegationLimits bound delegation per work item.
type DelegationLimits struct {
	MaxDepth       int        `json:"max_depth"`         // child of a plan task = 1 (default 2)
	MaxPerTask     int        `json:"max_per_task"`      // children per parent (default 4)
	MaxPerWorkItem int        `json:"max_per_work_item"` // accepted delegations per work item (default 16)
	MaxSE          SideEffect `json:"max_side_effect"`   // highest child side-effect class (default SE1)
	// BudgetShare: a child gets at most this share of its parent's planned budget; all children together at most
	// the parent's budget (default 0.5).
	BudgetShare float64 `json:"budget_share"`
}

// WithDefaults fills zero values.
func (l DelegationLimits) WithDefaults() DelegationLimits {
	if l.MaxDepth <= 0 {
		l.MaxDepth = 2
	}
	if l.MaxPerTask <= 0 {
		l.MaxPerTask = 4
	}
	if l.MaxPerWorkItem <= 0 {
		l.MaxPerWorkItem = 16
	}
	if l.MaxSE == "" {
		l.MaxSE = "SE1"
	}
	if l.BudgetShare <= 0 || l.BudgetShare > 1 {
		l.BudgetShare = 0.5
	}
	return l
}

// Delegation statuses.
const (
	DelegationAccepted  = "accepted"
	DelegationRunning   = "running"
	DelegationCompleted = "completed"
	DelegationFailed    = "failed"
	DelegationCancelled = "cancelled"
	DelegationRejected  = "rejected"
)

// DelegationOpen reports whether a delegation status is not terminal.
func DelegationOpen(status string) bool {
	return status == DelegationAccepted || status == DelegationRunning
}

// delegationRoles may be delegated to (never release / devops: deployments are plan-level, human-approved work).
var delegationRoles = map[string]bool{"developer": true, "frontend": true, "backend": true, "ai_engineer": true, "integration": true,
	"qa": true, "reviewer": true, "security": true, "verifier": true, "docs": true, "architect": true, "designer": true, "ba": true, "researcher": true}

// DelegationParent is the validated parent: a leased plan task or a running child.
type DelegationParent struct {
	TaskID         string     // platform task id
	RootTaskID     string     // the plan task at the root of the delegation chain (platform id)
	Depth          int        // 0 = plan task
	FencingToken   int64      // live token of the parent's session
	OwnershipPaths []string   //
	SideEffect     SideEffect //
	Budget         *Budget    // planned / delegated budget (nil ⇒ unknown)
}

// DelegationAsk is the part of a request the domain validates.
type DelegationAsk struct {
	ParentFencingToken int64
	Role               string
	Goal               string
	OwnershipPaths     []string
	SideEffect         SideEffect
	Budget             Budget
}

// OpenChild is an existing delegation the validation must respect.
type OpenChild struct {
	ParentTaskID   string
	Status         string
	OwnershipPaths []string
	Budget         Budget
}

// LeasedTask is a plan task currently holding its ownership paths.
type LeasedTask struct {
	TaskID         string // platform id
	OwnershipPaths []string
}

// DelegationVerdict is the outcome of ValidateDelegation.
type DelegationVerdict struct {
	OK     bool
	Reason string
	Depth  int
	Budget Budget // granted budget (clamped to the parent's remaining share)
	Paths  []string
}

func refuse(format string, args ...any) DelegationVerdict {
	return DelegationVerdict{Reason: fmt.Sprintf(format, args...)}
}

// ValidateDelegation checks a delegation request against the parent, the existing delegations of the work item and
// the leased plan tasks: live parent lease (fencing), role / side-effect policy, depth / fan-out limits, ownership
// (child ⊆ parent, disjoint from every other open child and every other leased task — no two writers on one path),
// and budget inheritance. Cycles cannot form: a child is always a NEW task whose only edge is to its parent, and the
// depth bound terminates chains; children never wait on each other (disjoint paths, no dependencies), so the parent
// waiting for its children cannot deadlock.
func ValidateDelegation(parent *DelegationParent, ask DelegationAsk, all []OpenChild, leased []LeasedTask, accepted int, lim DelegationLimits) DelegationVerdict {
	lim = lim.WithDefaults()
	if parent == nil {
		return refuse("parent task is not running in this work item")
	}
	if ask.ParentFencingToken <= 0 || ask.ParentFencingToken != parent.FencingToken {
		return refuse("stale parent fencing token %d (live token %d): only the current lease holder may delegate", ask.ParentFencingToken, parent.FencingToken)
	}
	role := strings.TrimSpace(ask.Role)
	if !delegationRoles[role] {
		return refuse("role %q cannot be delegated", ask.Role)
	}
	if strings.TrimSpace(ask.Goal) == "" {
		return refuse("goal is required")
	}
	se := ask.SideEffect
	if se == "" {
		se = "SE1"
	}
	if SideEffectRank(se) > SideEffectRank(lim.MaxSE) {
		return refuse("side-effect class %s exceeds the delegation ceiling %s", se, lim.MaxSE)
	}
	if parent.SideEffect != "" && SideEffectRank(se) > SideEffectRank(parent.SideEffect) {
		return refuse("side-effect class %s exceeds the parent's %s", se, parent.SideEffect)
	}
	depth := parent.Depth + 1
	if depth > lim.MaxDepth {
		return refuse("delegation depth limit %d reached", lim.MaxDepth)
	}
	if accepted >= lim.MaxPerWorkItem {
		return refuse("delegation limit %d per work item reached", lim.MaxPerWorkItem)
	}
	n := 0
	var used Budget
	for _, c := range all {
		if c.ParentTaskID == parent.TaskID && c.Status != DelegationRejected {
			n++
			used.Tokens += c.Budget.Tokens
			used.USD += c.Budget.USD
		}
	}
	if n >= lim.MaxPerTask {
		return refuse("fan-out limit %d sub-tasks per task reached", lim.MaxPerTask)
	}
	// ---- ownership
	paths := make([]string, 0, len(ask.OwnershipPaths))
	for _, p := range ask.OwnershipPaths {
		if p = NormalizePath(p); p != "" {
			paths = append(paths, p)
		}
	}
	if len(paths) == 0 && SideEffectRank(se) > 0 {
		return refuse("a %s sub-task needs ownership paths", se)
	}
	for _, p := range paths {
		if strings.Contains(p, "..") {
			return refuse("ownership path %q escapes the repository", p)
		}
		within := false
		for _, pp := range parent.OwnershipPaths {
			if PathWithin(p, pp) {
				within = true
				break
			}
		}
		if !within {
			return refuse("ownership path %s is outside the parent's ownership %v", p, parent.OwnershipPaths)
		}
	}
	for _, c := range all {
		if !DelegationOpen(c.Status) {
			continue
		}
		if x := OwnershipConflict(paths, c.OwnershipPaths); x != nil {
			return refuse("ownership %s overlaps open sub-task path %s", x[0], x[1])
		}
	}
	for _, l := range leased {
		if l.TaskID == parent.TaskID || l.TaskID == parent.RootTaskID {
			continue // the parent (chain) lends its own paths
		}
		if x := OwnershipConflict(paths, l.OwnershipPaths); x != nil {
			return refuse("ownership %s overlaps running task %s (%s)", x[0], l.TaskID, x[1])
		}
	}
	// ---- budget inheritance
	b := ask.Budget
	if pb := parent.Budget; pb != nil {
		if pb.Tokens > 0 {
			capT := min(int64(float64(pb.Tokens)*lim.BudgetShare), pb.Tokens-used.Tokens)
			if capT <= 0 {
				return refuse("the parent's token budget is exhausted by its sub-tasks")
			}
			if b.Tokens <= 0 || b.Tokens > capT {
				b.Tokens = capT
			}
		}
		if pb.USD > 0 {
			capU := min(pb.USD*lim.BudgetShare, pb.USD-used.USD)
			if capU <= 0 {
				return refuse("the parent's USD budget is exhausted by its sub-tasks")
			}
			if b.USD <= 0 || b.USD > capU {
				b.USD = capU
			}
		}
		if pb.WallClockSec > 0 && (b.WallClockSec <= 0 || b.WallClockSec > pb.WallClockSec) {
			b.WallClockSec = pb.WallClockSec
		}
		if pb.ToolCalls > 0 && (b.ToolCalls <= 0 || b.ToolCalls > pb.ToolCalls) {
			b.ToolCalls = pb.ToolCalls
		}
	}
	if b.Tokens <= 0 {
		return refuse("a sub-task needs a token budget")
	}
	return DelegationVerdict{OK: true, Depth: depth, Budget: b, Paths: paths}
}

// PathWithin reports whether ownership pattern child is contained in parent (literal, dir/** or glob match).
func PathWithin(child, parent string) bool {
	c, p := NormalizePath(child), NormalizePath(parent)
	if p == "" || p == "**" || p == "**/*" {
		return true
	}
	if c == "" {
		return false
	}
	if !IsGlob(p) {
		p = strings.TrimSuffix(p, "/")
		return c == p || strings.HasPrefix(c, p+"/")
	}
	if base, ok := strings.CutSuffix(p, "/**"); ok && !IsGlob(base) {
		return c == base || strings.HasPrefix(c, base+"/")
	}
	return !IsGlob(c) && GlobToRegexp(p).MatchString(c)
}
