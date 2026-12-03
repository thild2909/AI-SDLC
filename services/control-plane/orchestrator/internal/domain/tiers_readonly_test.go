package domain

import (
	"reflect"
	"testing"
)

func TestTaskGatesForReadOnlyRole(t *testing.T) {
	if got := TaskGatesFor(T1, "architect"); !reflect.DeepEqual(got, []string{"G1"}) {
		t.Fatalf("architect: %v", got)
	}
	if got := TaskGatesFor(T1, "developer"); !reflect.DeepEqual(got, TaskGates(T1)) {
		t.Fatalf("developer: %v", got)
	}
}

func TestReadOnlyTaskGatesForDropsReviewAndDiffGates(t *testing.T) {
	// T2 task gates: G1 G2 G3 G4 GD (G5 is work-item level)
	if got := TaskGatesFor(T2, "architect"); !reflect.DeepEqual(got, []string{"G1", "G4", "GD"}) {
		t.Fatalf("legacy architect T2: %v", got)
	}
	for _, role := range []string{"architect", "ba", "planner", "product"} {
		if got := ReadOnlyTaskGatesFor(T3, role); !reflect.DeepEqual(got, []string{"G1"}) {
			t.Fatalf("%s T3: %v", role, got)
		}
	}
	if got := ReadOnlyTaskGatesFor(T3, "developer"); !reflect.DeepEqual(got, TaskGates(T3)) {
		t.Fatalf("developer T3: %v", got)
	}
}

func TestRoleTaskGatesNeverEmpty(t *testing.T) {
	// T0 task gates are only G2; a read-only role drops G2 — it must still have a bindable gate (G1), else
	// EvaluateGates (needs ≥1 required gate) never passes and the task loops to escalation.
	for _, role := range []string{"architect", "ba", "planner", "product"} {
		if got := RoleTaskGates(T0, role); !reflect.DeepEqual(got, []string{"G1"}) {
			t.Fatalf("%s T0: %v", role, got)
		}
	}
	if got := RoleTaskGates(T0, "developer"); !reflect.DeepEqual(got, []string{"G2"}) {
		t.Fatalf("developer T0: %v", got)
	}
}

func TestRoleTaskGatesNoDiffRolesSkipReviewAndDiffGates(t *testing.T) {
	// reviewer / security / verifier run checks (G2/G3) but commit no diff: G4/GD would only ever see an empty run.
	for _, role := range []string{"reviewer", "security", "verifier"} {
		if got := RoleTaskGates(T3, role); !reflect.DeepEqual(got, []string{"G1", "G2", "G3"}) {
			t.Fatalf("%s T3: %v", role, got)
		}
	}
	if got := RoleTaskGates(T3, "architect"); !reflect.DeepEqual(got, []string{"G1"}) {
		t.Fatalf("architect T3: %v", got)
	}
	if got := RoleTaskGates(T3, "developer"); !reflect.DeepEqual(got, TaskGates(T3)) {
		t.Fatalf("developer T3: %v", got)
	}
}

func TestRoleTaskGatesSpecialistRoles(t *testing.T) {
	// database / monitoring are read-only (only G1 binds); frontend / backend are builders like the developer
	for _, role := range []string{"database", "monitoring", "designer"} {
		if got := RoleTaskGates(T3, role); !reflect.DeepEqual(got, []string{"G1"}) {
			t.Fatalf("%s T3: %v", role, got)
		}
	}
	for _, role := range []string{"frontend", "backend"} {
		if got := RoleTaskGates(T3, role); !reflect.DeepEqual(got, TaskGates(T3)) {
			t.Fatalf("%s T3: %v", role, got)
		}
	}
	p := Plan{Tasks: []PlannedTask{{ID: "T-1", Role: "backend", AcceptanceRefs: []string{"AC-1"}}}}
	found := false
	for _, f := range ValidatePlan(p, T1, []string{"AC-1"}) {
		found = found || f == "T-1 has no ownership paths"
	}
	if !found {
		t.Fatal("a backend task without ownership paths must be a plan finding")
	}
}

func TestPlanTaskGatesThreatModelIsReadOnly(t *testing.T) {
	// the design-stage threat model (security, T-threat*) runs before any builder: no code to lint, no AC test to
	// prove — G2/G3 blocked it forever. It is bound to G1 like the other design tasks.
	for _, tier := range []Tier{T0, T1, T3} {
		for _, id := range []string{"T-threat", "T-threat-2"} {
			if got := PlanTaskGates(tier, "security", id); !reflect.DeepEqual(got, []string{"G1"}) {
				t.Fatalf("%s %s: %v", tier, id, got)
			}
		}
	}
	// the post-implementation security review and every other task keep the role gates
	if got := PlanTaskGates(T1, "security", "T-secreview"); !reflect.DeepEqual(got, []string{"G1", "G2", "G3"}) {
		t.Fatalf("secreview: %v", got)
	}
	if got := PlanTaskGates(T1, "developer", "T-threat"); !reflect.DeepEqual(got, RoleTaskGates(T1, "developer")) {
		t.Fatalf("developer: %v", got)
	}
}

// Docs tasks write documents: G2/G4/GD never apply; G3 (documentation checks per AC) and G1 do.
func TestDocsRoleGates(t *testing.T) {
	for tier, want := range map[Tier][]string{T1: {"G1", "G3"}, T2: {"G1", "G3"}, T3: {"G1", "G3"}} {
		if got := PlanTaskGates(tier, "docs", "T-01-docs"); !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: %v, want %v", tier, got, want)
		}
	}
}
