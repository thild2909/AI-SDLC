package loop

import (
	"context"
	"strings"
	"testing"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
)

func prose(n int) string { return strings.Repeat("The budget period is one calendar month. ", n/7+1) }

func TestDocProblems(t *testing.T) {
	good := "# Budget model\n\nCovers AC-12.\n\n" + prose(140) + "\n```mermaid\nerDiagram\n  A ||--o{ B : has\n```\n"
	if p := docProblems(good); len(p) != 0 {
		t.Fatalf("substantive document flagged: %v", p)
	}
	cases := map[string]string{
		"words":       "# Title\n\nCovers AC-1. Short.\n",
		"placeholder": "# T\n\nAC-1\n\n" + prose(140) + "\nTBD: the cost lines.\n",
		"fence":       "# T\n\nAC-1\n\n" + prose(140) + "\n```mermaid\nerDiagram\n",
		"mermaid":     "# T\n\nAC-1\n\n" + prose(140) + "\n```mermaid\n```\n",
	}
	for name, doc := range cases {
		if len(docProblems(doc)) == 0 {
			t.Fatalf("%s: problem not detected", name)
		}
	}
	// headings and code do not count as prose
	if len(docProblems("# "+prose(200)+"\n```\n"+prose(200)+"\n```\n")) == 0 {
		t.Fatal("a document of headings and code passed as prose")
	}
}

func TestMentionsAC(t *testing.T) {
	for text, want := range map[string]bool{"Covers AC-1 and AC-2.": true, "Covers AC-10.": false, "(AC-1)": true, "AC-1": true, "XAC-1": false} {
		if got := mentionsAC(text, "AC-1"); got != want {
			t.Fatalf("mentionsAC(%q) = %v, want %v", text, got, want)
		}
	}
}

func TestRunDocsChecks(t *testing.T) {
	ws := &nativeWS{fakeWorkspace: newWorkspace(nil)}
	ws.apply("docs/budget-model.md", "# Budget model\n\nAcceptance criteria: AC-1.\n\n"+prose(140))
	ws.apply("docs/open-questions.md", "# Open questions\n\nAC-2\n\nTODO\n")
	ws.apply("src/app.ts", "export const x = 1 // AC-3")
	c := &Controller{D: Deps{Workspace: ws, Svc: &clients.Set{}}}
	s := &Session{Contract: &commonv1.TaskContract{TaskId: "T-01-docs", RequiredChecks: []string{"docs:AC-1", "docs:AC-2", "docs:AC-3"}},
		St: &LoopState{Checks: map[string]string{}}, Br: &Breakers{}}
	df, err := ws.Diff(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	dc := c.runDocsChecks(context.Background(), s, df)
	want := map[string]string{"docs:AC-1": "passed", "docs:AC-2": "failed", "docs:AC-3": "failed"}
	for id, r := range want {
		if s.St.Checks[id] != r || !dc.Ran[id] {
			t.Fatalf("%s = %q (ran %v), want %s", id, s.St.Checks[id], dc.Ran[id], r)
		}
	}
	all := ""
	for _, b := range dc.Blockers {
		all += b.Detail + "\n"
	}
	if !strings.Contains(all, "docs/open-questions.md: only") || !strings.Contains(all, "no changed document names AC-3") {
		t.Fatalf("blockers do not explain the failures:\n%s", all)
	}
	if len(dc.Blockers) != 2 {
		t.Fatalf("want 2 blockers, got %d:\n%s", len(dc.Blockers), all)
	}
}

func TestDocsBriefReplacesTheManifestBrief(t *testing.T) {
	ct := &commonv1.TaskContract{TaskId: "T-01-docs", RequiredChecks: []string{"docs:AC-1"}}
	if b := checksBrief(ct); !strings.Contains(b, "documentation checks") || strings.Contains(b, "manifest\n") {
		t.Fatalf("docs brief: %s", b)
	}
}
