package workflows

import (
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/workflow"
)

// resultHeads: the distinct head commits of the completed graph run, in plan order (wil-publish-result). Every task's
// head already contains its upstream heads (a task starts from the merge of its dependencies), so merging them all
// is idempotent; read-only tasks report their unchanged base and are deduplicated away.
func (s *lifecycle) resultHeads() []model.ResultHead {
	byTask := map[string]model.GraphNode{}
	for _, n := range s.resultNodes {
		byTask[n.TaskID] = n
	}
	seen := map[string]bool{}
	var out []model.ResultHead
	for _, id := range s.plan.TaskIDs() {
		n, ok := byTask[id]
		if !ok || n.HeadCommit == "" || seen[n.HeadCommit] || n.HeadCommit == s.in.BaseCommit {
			continue
		}
		seen[n.HeadCommit] = true
		h := model.ResultHead{TaskID: id, HeadCommit: n.HeadCommit}
		if t := s.tasks[id]; t != nil {
			h.PlatformID = t.PlatformID
		}
		if pt, ok := s.plan.Task(id); ok {
			h.Role = pt.Role
		}
		out = append(out, h)
	}
	return out
}

// publishResult publishes the work item's result once every task is verified: the task heads are merged into
// refs/heads/wi/<work item> of the integration repository, and the work-item workspace_diff evidence + change set are
// recorded (harness PublishResult). Best effort: the outcome is recorded as an event, a failure never blocks the
// lifecycle (the per-task diffs remain available as task evidence).
func (s *lifecycle) publishResult(ctx workflow.Context) {
	in := model.PublishResultIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, Title: s.in.Title, RepoRef: s.in.RepoRef, BaseCommit: s.in.BaseCommit, Tier: s.tier, Heads: s.resultHeads()}
	var out model.PublishResultOut
	if err := workflow.ExecuteActivity(bestEffortCtx(ctx), a.PublishResult, in).Get(ctx, &out); err != nil {
		workflow.GetLogger(ctx).Warn("work item result publishing failed (best effort)", "error", err)
		s.emit(ctx, "work_item.result_publish_failed", map[string]any{"error": err.Error(), "heads": in.Heads})
		return
	}
	s.published = &out
	if !out.Published {
		s.emit(ctx, "work_item.result_not_published", map[string]any{"reason": out.Reason, "heads": in.Heads})
		return
	}
	s.emit(ctx, "work_item.result_published", map[string]any{
		"branch": out.Branch, "head_commit": out.HeadCommit, "base_commit": out.BaseCommit, "evidence_id": out.EvidenceID,
		"change_set_id": out.ChangeSetID, "files": out.Files, "additions": out.Additions, "deletions": out.Deletions, "heads": in.Heads,
	})
}
