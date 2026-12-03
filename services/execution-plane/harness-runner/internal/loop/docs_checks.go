package loop

import (
	"context"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/diff"
)

// Documentation checks (`docs:<AC>`, contract.DocsCheckPrefix): a docs-role task writes documents, not code, so it has
// no unit test that could prove its acceptance criteria. The harness checks the Markdown files the task changed
// itself at every completion claim (no shell, no manifest): an AC passes when at least one changed document names it
// and every document naming it is substantive — enough prose, no placeholder text, closed code fences, no empty
// Mermaid block. The result is recorded as `check_result` evidence (method docs_check) bound to the AC. A requester
// review of the documents follows (orchestrator design review); this check only proves the structure.

// minDocWords: prose words (outside headings and code blocks) a document needs to count as substantive.
const minDocWords = 120

var (
	docPlaceholder = regexp.MustCompile(`(?i)\b(TODO|TBD|FIXME|lorem ipsum|placeholder|coming soon|to be written|fill (this|me) in)\b`)
	docWord        = regexp.MustCompile(`[\p{L}\p{N}][\p{L}\p{N}'’-]*`)
)

// isDocFile: a Markdown document the docs checks examine.
func isDocFile(path string) bool {
	p := strings.ToLower(path)
	return strings.HasSuffix(p, ".md") || strings.HasSuffix(p, ".mdx") || strings.HasSuffix(p, ".markdown")
}

// docProblems lists why a document is not substantive (empty ⇒ fine).
func docProblems(text string) []string {
	var out []string
	inFence, fenceLang, fenceBody, words := false, "", 0, 0
	for _, line := range strings.Split(text, "\n") {
		t := strings.TrimSpace(line)
		if strings.HasPrefix(t, "```") || strings.HasPrefix(t, "~~~") {
			if !inFence {
				inFence, fenceLang, fenceBody = true, strings.ToLower(strings.TrimSpace(t[3:])), 0
			} else {
				if fenceLang == "mermaid" && fenceBody == 0 {
					out = append(out, "an empty mermaid block")
				}
				inFence = false
			}
			continue
		}
		if inFence {
			if t != "" {
				fenceBody++
			}
			continue
		}
		if strings.HasPrefix(t, "#") {
			continue
		}
		words += len(docWord.FindAllString(t, -1))
	}
	if inFence {
		out = append(out, "an unclosed code fence")
	}
	if words < minDocWords {
		out = append(out, fmt.Sprintf("only %d words of prose (at least %d)", words, minDocWords))
	}
	if m := docPlaceholder.FindString(text); m != "" {
		out = append(out, fmt.Sprintf("placeholder text %q", m))
	}
	return out
}

// mentionsAC: the document names the acceptance criterion (whole id, e.g. AC-1 but not AC-10).
func mentionsAC(text, ac string) bool {
	re, err := regexp.Compile(`(^|[^\w-])` + regexp.QuoteMeta(ac) + `($|[^\w-]|-[^\d])`)
	return err == nil && re.MatchString(text)
}

// runDocsChecks runs the required `docs:<AC>` checks against the Markdown files of the task diff.
func (c *Controller) runDocsChecks(ctx context.Context, s *Session, df diff.Diff) declaredChecks {
	dc := declaredChecks{Ran: map[string]bool{}, Explained: map[string]bool{}, Waived: map[string]bool{}}
	var ids []string
	for _, id := range s.Contract.RequiredChecks {
		if strings.HasPrefix(id, contract.DocsCheckPrefix) {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return dc
	}
	sort.Strings(ids)
	fr, _ := c.D.Workspace.(FileReader)
	docs := map[string]string{}
	var paths []string
	for _, f := range df.Files {
		if f.Status == "deleted" || !isDocFile(f.Path) {
			continue
		}
		text := strings.Join(f.AddedLines, "\n")
		if fr != nil {
			if raw, err := fr.ReadFile(ctx, f.Path); err == nil {
				text = string(raw)
			}
		}
		docs[f.Path] = text
		paths = append(paths, f.Path)
	}
	sort.Strings(paths)
	allPassed := true
	for _, id := range ids {
		ac := strings.TrimPrefix(id, contract.DocsCheckPrefix)
		var covering, problems []string
		for _, p := range paths {
			if !mentionsAC(docs[p], ac) {
				continue
			}
			covering = append(covering, p)
			for _, pr := range docProblems(docs[p]) {
				problems = append(problems, p+": "+pr)
			}
		}
		result := "passed"
		switch {
		case len(paths) == 0:
			result = "failed"
			problems = []string{"the task changed no Markdown document"}
		case len(covering) == 0:
			result = "failed"
			problems = []string{"no changed document names " + ac + " (open each document with the acceptance criteria it covers)"}
		case len(problems) > 0:
			result = "failed"
		}
		delete(s.St.Checks, id)
		s.St.Checks[id] = result
		dc.Ran[id] = true
		if eid := c.recordEvidence(ctx, s, "check_result", map[string]any{"check_id": id, "result": result, "capability": "docs.check",
			"files": covering, "problems": problems}); eid != "" {
			s.St.EvidenceRefs = appendUnique(s.St.EvidenceRefs, eid)
		}
		if result != "passed" {
			allPassed = false
			dc.Blockers = append(dc.Blockers, Blocker{Kind: "check_failed", Detail: "documentation check " + id + " failed: " + strings.Join(problems, "; "), Location: id})
		}
	}
	c.observeCheck(s, allPassed)
	return dc
}

// docsBrief tells a docs task how its documentation checks are run.
func docsBrief(ids []string) string {
	return "Required checks (exact ids): " + strings.Join(ids, ", ") + ". These are documentation checks the harness runs itself when you claim " +
		"completion — no manifest and no tests: each acceptance criterion passes when a Markdown document you changed names its id (e.g. " +
		"open every document with the acceptance criteria it covers) and every such document has at least " + fmt.Sprint(minDocWords) +
		" words of prose, no TODO / TBD / placeholder text, closed code fences and no empty Mermaid block.\n"
}
