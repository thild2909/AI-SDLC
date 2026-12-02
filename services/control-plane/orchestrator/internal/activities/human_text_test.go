package activities

import (
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
)

func TestQuestionContext(t *testing.T) {
	if got := questionContext(model.Question{Rationale: " Decides who can reset. ", Dimension: "users"}); got != "Decides who can reset." {
		t.Fatalf("AI rationale wins: %q", got)
	}
	for dim, want := range map[string]string{
		"replay_gap": "gate G1", "ambiguity": "too unclear", "graph_interrupt": "agent paused", "edge_cases": "edge cases",
	} {
		if got := questionContext(model.Question{Dimension: dim}); !strings.Contains(got, want) {
			t.Fatalf("%s: %q does not contain %q", dim, got, want)
		}
	}
	if got := questionContext(model.Question{}); got != "" {
		t.Fatalf("unknown kind: %q", got)
	}
}

func TestApprovalSummary(t *testing.T) {
	// values arrive JSON-decoded in the activity: slices are []any
	plan := approvalSummary("plan:wi-1", "SE1", map[string]any{"tasks": []any{1, 2, 3}})
	if !strings.Contains(plan, "3 tasks") || !strings.Contains(plan, "SE1") || strings.Contains(plan, "wi-1") {
		t.Fatalf("plan: %q", plan)
	}
	spec := approvalSummary("spec:wi-1", "SE0", map[string]any{"goal": "Users reset their password", "acceptance": []any{1}})
	if !strings.Contains(spec, "\"Users reset their password\"") || !strings.Contains(spec, "1 acceptance criterion") {
		t.Fatalf("spec: %q", spec)
	}
	task := approvalSummary("task:t-1", "SE2", map[string]any{"title": "Migrate users table", "role": "database", "reason": "drops a column"})
	if !strings.Contains(task, "\"Migrate users table\" (database agent)") || !strings.Contains(task, "Reason: drops a column") {
		t.Fatalf("task: %q", task)
	}
	if got := approvalSummary("weird", "SE3", nil); !strings.Contains(got, "weird") {
		t.Fatalf("default: %q", got)
	}
}
