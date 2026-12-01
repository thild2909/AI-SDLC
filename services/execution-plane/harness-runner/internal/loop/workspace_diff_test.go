package loop

import (
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
)

// Code & Reviews: a task that reaches ready-for-verification records its workspace `git diff` as evidence
// (kind workspace_diff) so the platform can build the change set and run the review producers (G4/GD evidence).
func TestCompletionRecordsWorkspaceDiffEvidence(t *testing.T) {
	h := build(t, hopts{turns: []adapters.MockTurn{
		turn(write("src/auth/login.ts", good, "c1"), usage(100, 10, 0.001)),
		turn(tool("test.run", map[string]any{"command": "npm test"}, "c2")),
		turn(claim("login implemented", "ev_local_1")),
	}})
	r := h.run(t, 1)
	if r.Outcome != ReadyForVerification {
		t.Fatalf("outcome %s: %s", r.Outcome, r.Reason)
	}
	var found bool
	for _, rec := range h.evidence.Records {
		f := rec.GetFields()
		if f["kind"].GetStringValue() != "workspace_diff" {
			continue
		}
		found = true
		data := f["data"].GetStructValue().GetFields()
		if !strings.Contains(data["unified_diff"].GetStringValue(), "src/auth/login.ts") || data["truncated"].GetBoolValue() {
			t.Fatalf("workspace diff payload %v", data)
		}
		if data["base_commit"].GetStringValue() != "base123" {
			t.Fatalf("base commit %v", data["base_commit"])
		}
	}
	if !found {
		t.Fatalf("no workspace_diff evidence in %v", h.evidence.Kinds())
	}
}

func TestCapWorkspaceDiffKeepsWholeFiles(t *testing.T) {
	a := "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n"
	b := "diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-x\n+" + strings.Repeat("z", 100) + "\n"
	if got, cut := capWorkspaceDiff(a+b, 1000); got != a+b || cut {
		t.Fatal("under the cap the diff is unchanged")
	}
	if got, cut := capWorkspaceDiff(a+b, len(a)+20); got != a || !cut {
		t.Fatalf("cut at the file boundary: %q %v", got, cut)
	}
	if got, cut := capWorkspaceDiff(b, 10); got != "" || !cut {
		t.Fatalf("a single oversized file is dropped entirely: %q", got)
	}
}
