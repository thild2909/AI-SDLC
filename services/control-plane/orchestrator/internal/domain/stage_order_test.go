package domain

import (
	"strings"
	"testing"
)

// The plan shape found on the server (2026-12-03): the UI/UX design depended on the contract only, so it ran next to
// the data model and the threat model of step 3.
func TestStageOrderFindingsCatchAUIDesignRacingStep3(t *testing.T) {
	bad := Plan{Tasks: []PlannedTask{
		{ID: "T-contract", Role: "architect", OutputContract: "api://wi/contract"},
		{ID: "T-data", Role: "database", DependsOn: []string{"T-contract"}},
		{ID: "T-threat", Role: "security", DependsOn: []string{"T-contract"}},
		{ID: "T-design", Role: "designer", DependsOn: []string{"T-contract"}},
		{ID: "T-01-dev", Role: "developer", DependsOn: []string{"T-contract", "T-data", "T-threat", "T-design"}},
	}}
	f := StageOrderFindings(bad)
	if len(f) != 2 || !strings.Contains(strings.Join(f, "\n"), "T-design (designer) starts before T-data") || !strings.Contains(strings.Join(f, "\n"), "before T-threat") {
		t.Fatalf("findings: %v", f)
	}
	good := bad
	good.Tasks = append([]PlannedTask{}, bad.Tasks...)
	good.Tasks[3] = PlannedTask{ID: "T-design", Role: "designer", DependsOn: []string{"T-contract", "T-data", "T-threat"}}
	if f := StageOrderFindings(good); len(f) != 0 {
		t.Fatalf("ordered plan flagged: %v", f)
	}
	early := good
	early.Tasks = append([]PlannedTask{}, good.Tasks...)
	early.Tasks[4] = PlannedTask{ID: "T-01-dev", Role: "developer", DependsOn: []string{"T-contract", "T-data", "T-threat"}}
	if f := StageOrderFindings(early); len(f) != 1 || !strings.Contains(f[0], "before T-design") {
		t.Fatalf("builder before the UI design not caught: %v", f)
	}
}
