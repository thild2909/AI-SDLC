package loop

import "github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/diff"

// workspaceChanges is the KWorkspaceChanges journal payload: base commit + per-file status (added | modified |
// deleted) and line counts of the accepted completion's diff.
func workspaceChanges(base string, files []diff.FileDiff) map[string]any {
	out := make([]any, 0, len(files))
	for _, f := range files {
		out = append(out, map[string]any{"path": f.Path, "status": f.Status, "additions": len(f.AddedLines), "deletions": len(f.RemovedLines)})
	}
	return map[string]any{"base_commit": base, "files": out}
}
