package loop

import (
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

func TestCitedEvidenceRefs(t *testing.T) {
	p := map[string]any{
		"summary": "x", "evidence_refs": []any{"ev_2", "ev_1"}, "evidenceRefs": []any{"ev_3"},
		"evidence": []any{map[string]any{"evidence_id": "ev_4", "kind": "test"}},
		"verdicts": []any{map[string]any{"ac_id": "AC-1", "evidence_ids": []any{"ev_5", "ev_1"}}},
	}
	if got := CitedEvidenceRefs(p); !reflect.DeepEqual(got, []string{"ev_1", "ev_2", "ev_3", "ev_4", "ev_5"}) {
		t.Fatalf("%v", got)
	}
	if got := CitedEvidenceRefs(map[string]any{"summary": "x"}); len(got) != 0 {
		t.Fatalf("%v", got)
	}
}

func TestValidateOutputSchemas(t *testing.T) {
	fields := func(vs []Violation) string {
		var out []string
		for _, v := range vs {
			out = append(out, v.Field)
		}
		return strings.Join(out, ",")
	}
	claim := map[string]any{"task_id": "t_1", "summary": "done", "acceptance_refs": []any{"AC-1"},
		"evidence": []any{map[string]any{"evidence_id": "ev_1"}}, "checks": map[string]any{"unit": "passed"}}
	if got := fields(ValidateOutput(OutputSchemas["completion-claim@1"], claim)); got != "" {
		t.Fatalf("valid completion claim: %s", got)
	}
	bad := map[string]any{"summary": "done", "acceptance_refs": "AC-1", "evidence": []any{}, "checks": map[string]any{"unit": "green"}}
	if got := fields(ValidateOutput(OutputSchemas["completion-claim@1"], bad)); got != "task_id,acceptance_refs,evidence,checks" {
		t.Fatalf("invalid completion claim: %s", got)
	}
	check := map[string]any{"verdicts": []any{map[string]any{"ac_id": "AC-1", "status": "passed", "proof_level": "P2", "evidence_ids": []any{"ev_1"}}},
		"checks": map[string]any{"unit": "passed"}, "unknowns": []any{map[string]any{"text": "flaky env", "severity": "low"}}}
	if got := fields(ValidateOutput(OutputSchemas["check-result@1"], check)); got != "" {
		t.Fatalf("valid check result: %s", got)
	}
	badCheck := map[string]any{"verdicts": []any{map[string]any{"ac_id": "AC-1", "status": "ok"}, "x"}, "checks": map[string]any{},
		"unknowns": []any{map[string]any{"text": "t", "severity": "urgent"}}}
	if got := fields(ValidateOutput(OutputSchemas["check-result@1"], badCheck)); got != "verdicts[0].status,verdicts[0].proof_level,verdicts[1],unknowns[0].severity" {
		t.Fatalf("invalid check result: %s", got)
	}
	if got := fields(ValidateOutput(OutputSchemas["review-verdict@1"], map[string]any{"verdict": "approve", "comments": []any{map[string]any{"file": "a", "line": 1.5, "problem": "p", "suggestion": "s"}}})); got != "comments[0].line" {
		t.Fatalf("review verdict: %s", got)
	}
	if got := fields(ValidateOutput(OutputSchemas["test-report@1"], map[string]any{"tests": map[string]any{"t": "passed"}, "ac_links": map[string]any{"AC-1": []any{"t", 2.0}}})); got != "ac_links.AC-1" {
		t.Fatalf("test report: %s", got)
	}
	if ValidateOutput(nil, map[string]any{}) != nil {
		t.Fatal("nil schema validates nothing")
	}
}

// The role → output_schema mapping comes from agents/roles/*.json; every harness-relevant schema is known.
func TestLoadRoleOutputSchemasFromRepo(t *testing.T) {
	m, err := LoadRoleOutputSchemas(filepath.Join("..", "..", "..", "..", "..", "agents", "roles"))
	if err != nil {
		t.Fatal(err)
	}
	if m["verifier"] != "check-result@1" || m["developer"] != "completion-claim@1" {
		t.Fatalf("%v", m)
	}
	for role, id := range m {
		if OutputSchemas[id] == nil && id != "spec-body@1" && id != "work-plan@1" {
			t.Fatalf("role %s: schema %s not ported", role, id)
		}
	}
}

func TestCompletionMarkerKeepsPayload(t *testing.T) {
	mk, found, valid := adapters.ExtractCompletionMarker(`done <msn:completion>{"summary":"s","evidence_refs":["ev_1"],"checks":{"unit":"passed"}}</msn:completion>`)
	if !found || !valid || mk.Payload["checks"] == nil || mk.Summary != "s" {
		t.Fatalf("%+v %v %v", mk, found, valid)
	}
}

func rejectedBlockers(t *testing.T, h *harness) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, e := range h.journal(t) {
		if e.Kind == state.KCompletionReject {
			for _, b := range e.Map()["blockers"].([]any) {
				out = append(out, b.(map[string]any))
			}
		}
	}
	return out
}

// A claim citing evidence that was never recorded for the task is rejected; the feedback lists the unknown ids. The
// corrected claim (citing the recorded check evidence) is accepted.
func TestClaimCitingUnknownEvidenceRejected(t *testing.T) {
	h := build(t, hopts{turns: []adapters.MockTurn{
		turn(write("src/auth/login.ts", good, "c1")),
		turn(tool("test.run", map[string]any{"command": "npm test"}, "c2")),
		turn(claim("done", "ev_1", "ev_made_up", "ev_404")),
		turn(claim("done", "ev_1")),
	}})
	r := h.run(t, 1)
	if r.Outcome != ReadyForVerification {
		t.Fatalf("%s %s", r.Outcome, r.Reason)
	}
	bs := rejectedBlockers(t, h)
	if len(bs) != 1 || bs[0]["kind"] != "unknown_evidence" || !strings.Contains(bs[0]["detail"].(string), "ev_404, ev_made_up") || strings.Contains(bs[0]["detail"].(string), "ev_1,") {
		t.Fatalf("blockers %v", bs)
	}
	fb := h.exec.Inputs[3].Input.Message
	if !strings.Contains(fb, "ev_made_up") || !strings.Contains(fb, "ev_404") {
		t.Fatalf("feedback must list the unknown ids: %s", fb)
	}
}

// With the role's output schema available, a claim payload that does not satisfy it is rejected (field-level
// feedback); a conforming payload is accepted. The system prompt names the schema.
func TestClaimValidatedAgainstRoleOutputSchema(t *testing.T) {
	badClaim := adapters.Event{Type: adapters.EvCompletionClaim, Summary: "verified", Payload: map[string]any{"summary": "verified",
		"verdicts": []any{map[string]any{"ac_id": "AC-1", "status": "great"}}}}
	goodClaim := adapters.Event{Type: adapters.EvCompletionClaim, Summary: "verified", Payload: map[string]any{"summary": "verified",
		"verdicts": []any{map[string]any{"ac_id": "AC-1", "status": "passed", "proof_level": "P2", "evidence_ids": []any{"ev_1"}}},
		"checks":   map[string]any{"unit": "passed"}}}
	h := build(t, hopts{cfg: func(c *Config) { c.RoleOutputSchemas = map[string]string{"developer": "check-result@1"} }, turns: []adapters.MockTurn{
		turn(write("src/auth/login.ts", good, "c1")),
		turn(tool("test.run", map[string]any{"command": "npm test"}, "c2")),
		turn(badClaim),
		turn(goodClaim),
	}})
	r := h.run(t, 1)
	if r.Outcome != ReadyForVerification {
		t.Fatalf("%s %s", r.Outcome, r.Reason)
	}
	if !strings.Contains(h.exec.Started[0].SystemPrompt, "output schema check-result@1") {
		t.Fatal("system prompt must name the output schema")
	}
	var details []string
	for _, b := range rejectedBlockers(t, h) {
		if b["kind"] != "claim_schema" {
			t.Fatalf("unexpected blocker %v", b)
		}
		details = append(details, b["detail"].(string))
	}
	joined := strings.Join(details, "\n")
	for _, want := range []string{"verdicts[0].status must be one of", "verdicts[0].proof_level required", "checks required"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %q in %s", want, joined)
		}
	}
}
