package activities

// Human-readable context for Inbox items. Approvers used to see "plan:wi-…" as the approval summary and bare question
// strings with no reason; these helpers give every question a "why" and every approval a one-paragraph summary when the
// workflow did not set one. Writing rules: agents/skills/humanizer.md (lead with the decision, concrete, plain words).

import (
	"fmt"
	"reflect"
	"strings"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
)

var dimensionWords = map[string]string{
	"goal": "goal", "users": "users and roles", "scope": "scope", "behaviour": "expected behaviour",
	"edge_cases": "edge cases and failure handling", "acceptance": "acceptance criteria", "constraints": "constraints",
}

// questionContext is the "why" shown above a question: the AI's rationale when it wrote one, else a reason by kind.
func questionContext(q model.Question) string {
	if r := strings.TrimSpace(q.Rationale); r != "" {
		return r
	}
	switch q.Dimension {
	case "replay_gap":
		return "The specification was checked by rebuilding it from its own acceptance criteria, and this point could " +
			"not be reproduced. Spec approval (gate G1) waits until it is answered."
	case "ambiguity":
		return "The request is still too unclear to write a specification. Your answer decides what gets built."
	case "graph_interrupt":
		return "An agent paused while working on this task and needs this answer to continue."
	}
	if w, ok := dimensionWords[q.Dimension]; ok {
		return fmt.Sprintf("Needed before the specification can be written: the answer settles the %s of this change.", w)
	}
	return ""
}

func str(m map[string]any, k string) string {
	if v, ok := m[k].(string); ok {
		return strings.TrimSpace(v)
	}
	return ""
}

func count(m map[string]any, k string) int {
	v := reflect.ValueOf(m[k])
	if v.Kind() == reflect.Slice || v.Kind() == reflect.Array || v.Kind() == reflect.Map {
		return v.Len()
	}
	return 0
}

func clip(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > n {
		return string(r[:n-1]) + "…"
	}
	return s
}

func plural(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}

// approvalSummary explains an approval to the person deciding it: what is approved, and what approving / rejecting does.
func approvalSummary(action string, se string, pkg map[string]any) string {
	kind, _, _ := strings.Cut(action, ":")
	var s string
	switch kind {
	case "spec":
		s = "Approve the specification of this work item"
		if g := str(pkg, "goal"); g != "" {
			s += fmt.Sprintf(" (goal: \"%s\")", clip(g, 160))
		}
		if n := count(pkg, "acceptance"); n > 0 {
			s += " with " + plural(n, "acceptance criterion", "acceptance criteria")
		}
		s += ". Approving lets the planner split it into tasks; rejecting sends it back for rework."
	case "plan":
		s = fmt.Sprintf("Approve the delivery plan: %s, highest side effect %s.", plural(count(pkg, "tasks"), "task", "tasks"), se) +
			" Approving starts the agents on these tasks; rejecting sends the plan back to the planner."
	case "release":
		s = fmt.Sprintf("Approve releasing this work item: %s finished with their gate evidence (side effect %s).",
			plural(count(pkg, "tasks"), "task", "tasks"), se) + " Approving starts the release; rejecting holds it."
	case "task":
		s = "Approve this task before it runs"
		if t := str(pkg, "title"); t != "" {
			s = fmt.Sprintf("Approve task \"%s\"", clip(t, 120))
			if r := str(pkg, "role"); r != "" {
				s += " (" + r + " agent)"
			}
			s += " before it runs"
		}
		s += fmt.Sprintf(": it has side effect %s.", se)
	case "design_review":
		s = "Review the design before the implementation builds on it"
		if t := str(pkg, "title"); t != "" {
			s += fmt.Sprintf(" (task \"%s\")", clip(t, 120))
		}
		s += ". Approving lets the implementation tasks start; rejecting sends the design back."
	case "discovery_signoff":
		s = "Sign off the discovery brief (problem, users, scope, success metrics) before the specification is drafted."
		if n := count(pkg, "gaps"); n > 0 {
			s += " " + plural(n, "open gap is", "open gaps are") + " listed in the details."
		}
	case "development_review":
		s = "Review the implementation (source code, migrations, APIs, pull request and code review) before testing starts." +
			" Approving moves the work to Testing & QA; requesting changes sends your feedback to the developers, who revise it and ask you again."
	case "qa_signoff":
		s = "Sign off the QA results before the release step. Approving accepts the test results; rejecting sends the work back."
	case "project.prd":
		s = "Approve the product requirements document (PRD) of this project. Approving lets the backlog be planned from it."
	case "project.backlog_accept":
		s = "Accept the proposed backlog. Approving creates these items as work."
	case "project.budget":
		s = "Approve more budget for this project. Approving lets the agents continue; rejecting stops spending."
	case "project.acceptance":
		s = "Accept the delivered project. Approving closes it as done."
	default:
		s = fmt.Sprintf("Approval needed (%s, side effect %s).", kind, se)
	}
	if r := str(pkg, "reason"); r != "" {
		s += " Reason: " + clip(r, 300)
	}
	if st, ok := pkg["stage"].(int); ok && st > 0 { // wil-stage-gates: the requester approves every SDLC stage
		s = fmt.Sprintf("Stage %d of 7 · %s: %s", st, str(pkg, "stage_title"), s)
		if kind != "development_review" {
			s += " To ask for changes, reject with what should change: the agents revise this stage and ask you again."
		}
	}
	return s
}
