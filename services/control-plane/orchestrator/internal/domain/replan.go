package domain

import "strings"

// specAttributionMarkers are the textual forms in which a SPEC / plan-level failure attribution reaches the
// orchestrator. The proto carries no attribution class on graph nodes (GraphNodeResult has status/outcome only), so
// the class arrives as text:
//   - harness PlanRecovery escalates SPEC attributions with the reason "SPEC failure: <root cause> — return to Product
//     Intelligence; no code changes"; the feature graph turns OUTCOME_ESCALATED into a needs_input node whose outcome
//     is that reason (or a graph-level interrupt/failure reason);
//   - the AI attribution judge's closed question `ac_contradictory` maps to FailureClass.SPEC;
//   - explicit class tags ("failure_class=SPEC", "spec_defect", "plan_defect").
var specAttributionMarkers = []string{
	"spec failure:", "failure_class=spec", "failure_class: spec", "class=spec", "ac_contradictory",
	"spec_defect", "spec defect", "plan_defect", "plan defect",
}

// IsSpecAttribution reports whether a failure/escalation text carries a SPEC- or plan-level attribution: the task
// cannot be fixed by repairing code, only by regenerating the plan (or the spec) — docs/06 recovery table.
func IsSpecAttribution(text string) bool {
	t := strings.ToLower(text)
	if t == "" {
		return false
	}
	for _, m := range specAttributionMarkers {
		if strings.Contains(t, m) {
			return true
		}
	}
	return false
}
