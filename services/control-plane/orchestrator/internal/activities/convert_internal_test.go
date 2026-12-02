package activities

import (
	"testing"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
)

// Typed requirements (BR/FR/NFR) survive DraftSpec → workflow state → PlanWork unchanged.
func TestSpecRequirementsRoundTrip(t *testing.T) {
	d := &aiv1.SpecDraft{Goal: "Reset passwords", Requirements: []*aiv1.Requirement{
		{Id: "BR-1", Kind: "business", Text: "Users reset without support", Source: "goal"},
		{Id: "NFR-1", Kind: "non_functional", Text: "p95 within 300 ms", AcceptanceRefs: []string{"AC-2"}, Priority: "must"},
	}}
	s := specFromPB(d, "spec_1", 2)
	want := []model.Requirement{{ID: "BR-1", Kind: "business", Text: "Users reset without support", Source: "goal"},
		{ID: "NFR-1", Kind: "non_functional", Text: "p95 within 300 ms", AcceptanceRefs: []string{"AC-2"}, Priority: "must"}}
	if len(s.Requirements) != 2 || s.Requirements[1].ID != want[1].ID || s.Requirements[1].Priority != "must" || s.Requirements[1].AcceptanceRefs[0] != "AC-2" {
		t.Fatalf("requirements = %+v", s.Requirements)
	}
	back := specPB(s)
	if len(back.GetRequirements()) != 2 || back.GetRequirements()[0].GetKind() != "business" || back.GetRequirements()[1].GetText() != "p95 within 300 ms" {
		t.Fatalf("pb = %+v", back.GetRequirements())
	}
}

func TestBriefTopicsListsOnlySectionsWithContent(t *testing.T) {
	got := briefTopics(map[string]any{"problem": "x", "users": []any{}, "data": nil, "scope": map[string]any{"must": []any{"a"}}, "metrics": "  ", "jobs": []any{"j"}})
	want := []string{"jobs", "problem", "scope"}
	if len(got) != len(want) {
		t.Fatalf("got %v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v", got)
		}
	}
}
