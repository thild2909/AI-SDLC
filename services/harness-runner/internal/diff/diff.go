// Package diff holds the workspace diff model and a unified-diff parser (`git diff -U0`).
package diff

import (
	"regexp"
	"strings"
)

// FileDiff is one changed file.
type FileDiff struct {
	Path         string   `json:"path"`
	Status       string   `json:"status"` // added | modified | deleted
	AddedLines   []string `json:"added_lines"`
	RemovedLines []string `json:"removed_lines"`
}

// Diff is the task diff against the base commit.
type Diff struct {
	Unified    string     `json:"-"`
	Files      []FileDiff `json:"files"`
	BaseCommit string     `json:"base_commit,omitempty"`
}

var gitHeader = regexp.MustCompile(`^diff --git a/(.+?) b/(.+)$`)

// ParseUnified parses `git diff` output into file diffs.
func ParseUnified(text string) []FileDiff {
	var files []FileDiff
	var cur *FileDiff
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSuffix(line, "\r")
		if strings.HasPrefix(line, "diff --git ") {
			m := gitHeader.FindStringSubmatch(line)
			p := ""
			if m != nil {
				p = m[2]
			}
			files = append(files, FileDiff{Path: p, Status: "modified", AddedLines: []string{}, RemovedLines: []string{}})
			cur = &files[len(files)-1]
			continue
		}
		if cur == nil {
			continue
		}
		switch {
		case strings.HasPrefix(line, "new file mode"):
			cur.Status = "added"
		case strings.HasPrefix(line, "deleted file mode"):
			cur.Status = "deleted"
		case strings.HasPrefix(line, "+++ "), strings.HasPrefix(line, "--- "), strings.HasPrefix(line, "@@"), strings.HasPrefix(line, "index "):
		case strings.HasPrefix(line, "+"):
			cur.AddedLines = append(cur.AddedLines, line[1:])
		case strings.HasPrefix(line, "-"):
			cur.RemovedLines = append(cur.RemovedLines, line[1:])
		}
	}
	return files
}

// Render produces a minimal unified diff from file diffs (used by fakes so guard.AuditEntropy gets real input).
func Render(files []FileDiff) string {
	var b strings.Builder
	for _, f := range files {
		b.WriteString("diff --git a/" + f.Path + " b/" + f.Path + "\n")
		switch f.Status {
		case "added":
			b.WriteString("new file mode 100644\n--- /dev/null\n+++ b/" + f.Path + "\n")
		case "deleted":
			b.WriteString("deleted file mode 100644\n--- a/" + f.Path + "\n+++ /dev/null\n")
		default:
			b.WriteString("--- a/" + f.Path + "\n+++ b/" + f.Path + "\n")
		}
		b.WriteString("@@ -1 +1 @@\n")
		for _, l := range f.RemovedLines {
			b.WriteString("-" + l + "\n")
		}
		for _, l := range f.AddedLines {
			b.WriteString("+" + l + "\n")
		}
	}
	return b.String()
}
