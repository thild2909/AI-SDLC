package domain

import (
	"sort"
	"strings"
)

// GateStatus values reported by the platform evidence service (docs/03 §9).
const (
	GatePassed = "passed"
	GateWaived = "waived"
)

// GateOutcome is one gate result as seen by the orchestrator.
type GateOutcome struct {
	Gate        string   `json:"gate"`
	Status      string   `json:"status"`
	ProofLevel  string   `json:"proof_level,omitempty"`
	Reasons     []string `json:"reasons,omitempty"`
	EvidenceIDs []string `json:"evidence_ids,omitempty"`
}

// GateSummary is the only accepted justification for Completed / Done transitions.
type GateSummary struct {
	Required    []string      `json:"required"`
	Results     []GateOutcome `json:"results"`
	AllPassed   bool          `json:"all_passed"` // platform's own verdict
	SummaryHash string        `json:"summary_hash"`
}

// GateEvaluation is the orchestrator's independent verdict over a GateSummary.
type GateEvaluation struct {
	Passed  bool     `json:"passed"`
	Missing []string `json:"missing,omitempty"`
	Failing []string `json:"failing,omitempty"`
}

// WaiverPrefix marks a reason carrying the waiver approval id; a `waived` gate counts only with it.
const WaiverPrefix = "waiver_approval:"

// EvaluateGates is the invariant check (docs/00 §4 #2/#3, ported from evaluateGateSummary):
// passing = at least one required gate, every required gate has a LATEST result `passed` (or `waived` backed by a
// waiver approval), the platform also says all_passed, and the summary carries a hash to bind the completion to.
// not_run / skipped / blocked / stale / failed / missing never count as passed.
func EvaluateGates(s GateSummary) GateEvaluation {
	latest := map[string]GateOutcome{}
	for _, r := range s.Results {
		latest[r.Gate] = r
	}
	required := dedupe(s.Required)
	var missing, failing []string
	for _, g := range required {
		r, ok := latest[g]
		if !ok {
			missing = append(missing, g)
			continue
		}
		if !gateOK(r) {
			failing = append(failing, g)
		}
	}
	passed := len(required) > 0 && len(missing) == 0 && len(failing) == 0 && s.AllPassed && s.SummaryHash != ""
	return GateEvaluation{Passed: passed, Missing: missing, Failing: failing}
}

func gateOK(r GateOutcome) bool {
	if r.Status == GatePassed {
		return true
	}
	if r.Status == GateWaived {
		for _, x := range r.Reasons {
			if strings.HasPrefix(x, WaiverPrefix) && len(x) > len(WaiverPrefix) {
				return true
			}
		}
	}
	return false
}

func dedupe(xs []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, x := range xs {
		if x != "" && !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	sort.Strings(out)
	return out
}

// FailureSummary renders failing/missing gates for inbox items and needs_fix reasons.
func (e GateEvaluation) FailureSummary() string {
	var parts []string
	if len(e.Failing) > 0 {
		parts = append(parts, "failing: "+strings.Join(e.Failing, ","))
	}
	if len(e.Missing) > 0 {
		parts = append(parts, "missing: "+strings.Join(e.Missing, ","))
	}
	if len(parts) == 0 {
		return "gate summary not accepted"
	}
	return strings.Join(parts, "; ")
}
