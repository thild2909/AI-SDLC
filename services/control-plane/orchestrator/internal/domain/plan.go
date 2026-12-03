package domain

import (
	"fmt"
	"sort"
)

// PlannedTask is the orchestrator's view of one node of the sealed plan (docs/03 §5.1).
type PlannedTask struct {
	ID             string     `json:"id"`
	Role           string     `json:"role"`
	Title          string     `json:"title"`
	DependsOn      []string   `json:"depends_on,omitempty"`
	SideEffect     SideEffect `json:"side_effect_class"`
	AcceptanceRefs []string   `json:"acceptance_refs,omitempty"`
	OwnershipPaths []string   `json:"ownership_paths,omitempty"`
	OutputContract string     `json:"output_contract,omitempty"`
	Budget         *Budget    `json:"budget,omitempty"`
	// Description: for humans (what the task does, why, done when); presentation only, not part of the plan hash.
	Description string `json:"description,omitempty"`
}

// Budget is the per-task budget planned by PlanWork; enforced downstream by the graph/harness (docs/03 §5.1 AX8).
type Budget struct {
	Tokens       int64   `json:"tokens,omitempty"`
	USD          float64 `json:"usd,omitempty"`
	WallClockSec int32   `json:"wall_clock_sec,omitempty"`
	ToolCalls    int32   `json:"tool_calls,omitempty"`
	RepairLoops  int32   `json:"repair_loops,omitempty"`
}

// Plan is the task DAG produced by PlanWork (contract-first; consensus for T3+).
type Plan struct {
	Tasks             []PlannedTask `json:"tasks"`
	ConsensusRequired bool          `json:"consensus_required"`
	ConsensusNotes    []string      `json:"consensus_notes,omitempty"`
	PlanHash          string        `json:"plan_hash"`
}

// MaxSideEffect is the highest side-effect class over all tasks.
func (p Plan) MaxSideEffect() SideEffect {
	xs := make([]SideEffect, 0, len(p.Tasks))
	for _, t := range p.Tasks {
		xs = append(xs, t.SideEffect)
	}
	return MaxSideEffect(xs)
}

// Task returns the task with the given id.
func (p Plan) Task(id string) (PlannedTask, bool) {
	for _, t := range p.Tasks {
		if t.ID == id {
			return t, true
		}
	}
	return PlannedTask{}, false
}

// TaskIDs returns the plan's task ids in plan order.
func (p Plan) TaskIDs() []string {
	out := make([]string, 0, len(p.Tasks))
	for _, t := range p.Tasks {
		out = append(out, t.ID)
	}
	return out
}

// TopologicalOrder returns a deterministic topological order, or an error naming a cycle member.
func (p Plan) TopologicalOrder() ([]string, error) {
	indeg := map[string]int{}
	next := map[string][]string{}
	for _, t := range p.Tasks {
		indeg[t.ID] += 0
		for _, d := range t.DependsOn {
			indeg[t.ID]++
			next[d] = append(next[d], t.ID)
		}
	}
	var queue, order []string
	for _, id := range p.TaskIDs() {
		if indeg[id] == 0 {
			queue = append(queue, id)
		}
	}
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		order = append(order, id)
		succ := append([]string(nil), next[id]...)
		sort.Strings(succ)
		for _, s := range succ {
			indeg[s]--
			if indeg[s] == 0 {
				queue = append(queue, s)
			}
		}
	}
	if len(order) != len(p.Tasks) {
		for _, id := range p.TaskIDs() {
			if indeg[id] > 0 {
				return nil, fmt.Errorf("task graph has a cycle through %s", id)
			}
		}
	}
	return order, nil
}

// ancestors returns all transitive predecessors of id.
func (p Plan) ancestors(id string) map[string]bool {
	out := map[string]bool{}
	var walk func(string)
	walk = func(x string) {
		t, ok := p.Task(x)
		if !ok {
			return
		}
		for _, d := range t.DependsOn {
			if !out[d] {
				out[d] = true
				walk(d)
			}
		}
	}
	walk(id)
	return out
}

// Ordered reports whether a and b are ordered by the DAG (one transitively depends on the other).
func (p Plan) Ordered(a, b string) bool { return p.ancestors(a)[b] || p.ancestors(b)[a] }

// implRoles implement acceptance criteria in code: the generalist developer and the frontend / backend / AI-engineer /
// integration specialists.
var implRoles = map[string]bool{"developer": true, "frontend": true, "backend": true, "ai_engineer": true, "integration": true}

// BuildsCode: the plan has a task that implements acceptance criteria in code (a runnable app may result; documents,
// designs and reviews alone do not).
func (p Plan) BuildsCode() bool {
	for _, t := range p.Tasks {
		if implRoles[t.Role] {
			return true
		}
	}
	return false
}

// IsStage3Task: SDLC step 3 (System Architecture & Design) — the interface contract, the data model, the threat model.
func IsStage3Task(t PlannedTask) bool {
	return (t.Role == "architect" && t.OutputContract != "") || t.Role == "database" || IsThreatModelTask(t.Role, t.ID)
}

// StageOrderFindings: the SDLC steps unlock strictly in order — every UI/UX design task (step 4) depends on every
// step-3 task, and every implementation task (step 5) on every design task of steps 3 and 4. A design task completes
// only once the requester approved it, so a step never starts before the previous one is approved.
func StageOrderFindings(p Plan) []string {
	var stage3, design []string
	for _, t := range p.Tasks {
		switch {
		case IsStage3Task(t):
			stage3 = append(stage3, t.ID)
			design = append(design, t.ID)
		case t.Role == "designer":
			design = append(design, t.ID)
		}
	}
	var out []string
	for _, t := range p.Tasks {
		var need []string
		switch {
		case t.Role == "designer":
			need = stage3
		case implRoles[t.Role]:
			need = design
		default:
			continue
		}
		anc := p.ancestors(t.ID)
		for _, d := range need {
			if d != t.ID && !anc[d] {
				out = append(out, fmt.Sprintf("%s (%s) starts before %s is approved: SDLC steps must unlock in order", t.ID, t.Role, d))
			}
		}
	}
	return out
}

// ValidatePlan is the deterministic critic (ported from plans.ts critique + descriptor checks). Findings block the
// plan; for T3+ it also enforces contract-first and the planning-consensus flag.
func ValidatePlan(p Plan, tier Tier, acIDs []string) []string {
	var out []string
	if len(p.Tasks) == 0 {
		return []string{"plan has no tasks"}
	}
	ids := map[string]bool{}
	for _, t := range p.Tasks {
		if t.ID == "" {
			out = append(out, "task without id")
			continue
		}
		if ids[t.ID] {
			out = append(out, fmt.Sprintf("duplicate task id %s", t.ID))
		}
		ids[t.ID] = true
	}
	for _, t := range p.Tasks {
		for _, d := range t.DependsOn {
			if !ids[d] {
				out = append(out, fmt.Sprintf("%s depends on unknown task %s", t.ID, d))
			}
		}
	}
	if len(out) > 0 {
		return out
	}
	if _, err := p.TopologicalOrder(); err != nil {
		return []string{err.Error()}
	}
	covered := map[string]bool{}
	for _, t := range p.Tasks {
		for _, a := range t.AcceptanceRefs {
			covered[a] = true
		}
	}
	for _, ac := range acIDs {
		if !covered[ac] {
			out = append(out, fmt.Sprintf("%s is not covered by any task", ac))
		}
	}
	for _, t := range p.Tasks {
		if implRoles[t.Role] && len(t.OwnershipPaths) == 0 {
			out = append(out, fmt.Sprintf("%s has no ownership paths", t.ID))
		}
	}
	for i := 0; i < len(p.Tasks); i++ {
		for k := i + 1; k < len(p.Tasks); k++ {
			a, b := p.Tasks[i], p.Tasks[k]
			if !p.Ordered(a.ID, b.ID) && OwnershipConflict(a.OwnershipPaths, b.OwnershipPaths) != nil {
				out = append(out, fmt.Sprintf("%s and %s may edit the same files concurrently", a.ID, b.ID))
			}
		}
	}
	out = append(out, StageOrderFindings(p)...)
	prof := Profile(tier)
	if prof.ContractFirst {
		hasContract := false
		for _, t := range p.Tasks {
			if t.OutputContract != "" && t.Role != "test_planner" { // the test plan is not an interface contract
				hasContract = true
			}
		}
		if !hasContract {
			out = append(out, fmt.Sprintf("%s plans must be contract-first (an output-contract node)", tier))
		}
	}
	if prof.PlanningConsensus && !p.ConsensusRequired {
		out = append(out, fmt.Sprintf("%s plans require planning consensus (planner → architect → critic)", tier))
	}
	return out
}
