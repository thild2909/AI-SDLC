package loop

import (
	"strings"
	"testing"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
)

// Design roles hand their accepted claim payload (schema fields only) to dependent builders; other roles do not.
func TestDesignArtifactOnlyForDesignRoles(t *testing.T) {
	c := &Controller{Cfg: Config{RoleOutputSchemas: map[string]string{"designer": "ui-spec@1", "architect": "design-note@1", "developer": "completion-claim@1"}}}
	claim := adapters.Event{Payload: map[string]any{"summary": "s", "evidence_refs": []any{"ev1"},
		"user_flows": []any{"user: open → submit → done"}, "screens": []any{map[string]any{"id": "S1", "name": "Reset", "purpose": "reset"}}}}
	id, art := c.designArtifact(&commonv1.TaskContract{Role: commonv1.AgentRole_AGENT_ROLE_DESIGNER}, claim)
	if id != "ui-spec@1" || art["screens"] == nil || art["user_flows"] == nil {
		t.Fatalf("designer artifact = %q %v", id, art)
	}
	if _, ok := art["summary"]; ok {
		t.Fatal("bookkeeping fields must not leak into the artifact")
	}
	if id, art := c.designArtifact(&commonv1.TaskContract{Role: commonv1.AgentRole_AGENT_ROLE_DEVELOPER}, claim); id != "" || art != nil {
		t.Fatalf("developer has no design artifact: %q %v", id, art)
	}
	if id, _ := c.designArtifact(&commonv1.TaskContract{Role: commonv1.AgentRole_AGENT_ROLE_ARCHITECT}, adapters.Event{Payload: map[string]any{"summary": "x"}}); id != "" {
		t.Fatal("an architect claim without design fields has no artifact")
	}
}

// The database role's data model is a design artifact too; a migration that is not backward compatible must carry
// rollback steps (migration safety) or the claim is rejected.
func TestDataModelArtifactAndMigrationSafety(t *testing.T) {
	c := &Controller{Cfg: Config{RoleOutputSchemas: map[string]string{"database": "data-model@1", "backend": "completion-claim@1"}}}
	model := map[string]any{"summary": "s",
		"entities": []any{map[string]any{"name": "orders", "fields": []any{map[string]any{"name": "id", "type": "uuid"}}}},
		"migrations": []any{
			map[string]any{"id": "0041_add_orders", "description": "create", "backward_compatible": true},
			map[string]any{"id": "0042_drop_legacy", "description": "drop", "backward_compatible": false, "rollback": []any{"restore legacy_orders"}},
		}}
	id, art := c.designArtifact(&commonv1.TaskContract{Role: commonv1.AgentRole_AGENT_ROLE_DATABASE}, adapters.Event{Payload: model})
	if id != "data-model@1" || art["entities"] == nil || art["migrations"] == nil {
		t.Fatalf("database artifact = %q %v", id, art)
	}
	if v := ValidateOutput(OutputSchemas["data-model@1"], model); len(v) != 0 {
		t.Fatalf("valid data model rejected: %v", v)
	}
	bm := BreakingMigrations(model)
	if len(bm) != 1 || bm[0].ID != "0042_drop_legacy" || len(bm[0].Rollback) != 1 {
		t.Fatalf("breaking migrations = %+v", bm)
	}
	noRollback := map[string]any{"migrations": []any{map[string]any{"id": "x", "description": "d", "backward_compatible": false}}}
	if bm := BreakingMigrations(noRollback); len(bm) != 1 || len(bm[0].Rollback) != 0 {
		t.Fatalf("missing rollback = %+v", bm)
	}
	fields := func(vs []Violation) string {
		var out []string
		for _, v := range vs {
			out = append(out, v.Field)
		}
		return strings.Join(out, ",")
	}
	missingFlag := map[string]any{"entities": model["entities"], "migrations": []any{map[string]any{"id": "x", "description": "d"}}}
	if got := fields(ValidateOutput(OutputSchemas["data-model@1"], missingFlag)); got != "migrations[0].backward_compatible" {
		t.Fatalf("backward_compatible must be required: %q", got)
	}
	if got := fields(ValidateOutput(OutputSchemas["incident-analysis@1"], map[string]any{"summary": "db down", "severity": "sev1"})); got != "severity" {
		t.Fatalf("incident severity enum: %q", got)
	}
}
