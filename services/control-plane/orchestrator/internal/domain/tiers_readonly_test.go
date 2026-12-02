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
