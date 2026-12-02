package loop

import (
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/diff"
)

func TestWorkspaceChangesPayload(t *testing.T) {
	p := workspaceChanges("abc", []diff.FileDiff{{Path: "a.ts", Status: "added", AddedLines: []string{"x", "y"}}, {Path: "b.ts", Status: "deleted", RemovedLines: []string{"z"}}})
	fs := p["files"].([]any)
	if p["base_commit"] != "abc" || len(fs) != 2 || fs[0].(map[string]any)["additions"] != 2 || fs[1].(map[string]any)["status"] != "deleted" {
		t.Fatalf("%+v", p)
	}
}

func TestLoopCSkillCandidateOverlayShapes(t *testing.T) {
	// learning/loop_bridge.py skill candidates: {skill_id, append_markdown}; target skill:<id> names it otherwise
	o := &CandidateOverlay{CandidateID: "c1", Kind: "skill", Payload: map[string]any{"skill_id": "api-design", "append_markdown": "## Lessons\n- x"}}
	if err := o.Validate(); err != nil || !strings.Contains(o.systemText(), `name="api-design"`) {
		t.Fatalf("%v %q", err, o.systemText())
	}
	o = &CandidateOverlay{CandidateID: "c2", Kind: "skill", Target: "skill:auth-tests", Payload: map[string]any{"text": "t"}}
	if err := o.Validate(); err != nil || !strings.Contains(o.systemText(), `name="auth-tests"`) || o.journal()["target"] != "skill:auth-tests" {
		t.Fatalf("%v %q", err, o.systemText())
	}
	if (&CandidateOverlay{CandidateID: "c3", Kind: "prompt", Payload: map[string]any{"prompt": "be terse"}}).Validate() != nil {
		t.Fatal("payload.prompt is overlay text")
	}
}
