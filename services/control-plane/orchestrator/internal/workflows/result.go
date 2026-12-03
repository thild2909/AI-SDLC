package workflows

import (
	"fmt"
	"strings"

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
	s.published = nil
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

// publishResultRequired is publishResult made blocking (wil-publish-blocking): when builder tasks produced heads, the
// work item cannot go on to verification/release without an integrated result. A failed or refused publish (merge
// conflict between task heads, harness unavailable) escalates with retry | cancel; retry publishes again.
func (s *lifecycle) publishResultRequired(ctx workflow.Context) error {
	for {
		s.publishResult(ctx)
		if len(s.resultHeads()) == 0 || (s.published != nil && (s.published.Published || s.published.NotConfigured)) {
			return nil // nothing changed (read-only work), the result is integrated, or no integration repository exists
		}
		reason := "work item result could not be integrated"
		if s.published != nil && s.published.Reason != "" {
			reason += ": " + s.published.Reason
		}
		inbox := s.escalate(ctx, s.in.WorkItemID, reason, map[string]any{"options": []string{"retry", "cancel"}, "recommended": "retry", "heads": s.resultHeads()})
		if inbox == "" {
			return stop(model.StatusFailed, "%s (escalation could not be created)", reason)
		}
		p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "result integration")
		if err != nil {
			return err
		}
		if d := p.Decision(); d != "retry" && d != "approved" {
			return stop(model.StatusCancelled, "%s; %s chose %q", reason, p.Actor, d)
		}
	}
}

// openPullRequest (wil-pull-request): when the harness pushed the published result to the project's remote, open — or
// reuse — THE pull request of that branch through the platform (WorkService.OpenResultPullRequest → Tool Gateway
// pr.publish_result). Best effort: not pushed / not configured / approval required / GitHub failure is recorded (state +
// event) and never blocks the lifecycle. Idempotent: a re-publish after re-planning pushes the same branch and the
// gateway reuses its open PR.
func (s *lifecycle) openPullRequest(ctx workflow.Context) {
	s.pullRequest = nil
	p := s.published
	if p == nil || !p.Published {
		return
	}
	if p.PushedBranch == "" {
		if p.PushError != "" {
			s.emit(ctx, "work_item.result_push_failed", map[string]any{"error": p.PushError, "remote": p.PushRemote, "head_commit": p.HeadCommit})
		}
		return
	}
	in := model.PullRequestIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, Title: s.in.Title, Remote: p.PushRemote, Branch: p.PushedBranch,
		BaseBranch: p.DefaultBranch, HeadCommit: p.HeadCommit}
	var out model.PullRequestOut
	if err := workflow.ExecuteActivity(bestEffortCtx(ctx), a.OpenPullRequest, in).Get(ctx, &out); err != nil {
		workflow.GetLogger(ctx).Warn("result pull request failed (best effort)", "error", err)
		s.pullRequest = &model.PullRequestOut{Reason: err.Error()}
		s.emit(ctx, "work_item.pull_request_failed", map[string]any{"error": err.Error(), "branch": p.PushedBranch})
		return
	}
	s.pullRequest = &out // the platform records the PR on the work item (change set URL + work_item.pull_request_* event)
}

// resultSummary is the integrated result shown in the release approval package (nil fields when nothing was published).
// The push / pull request keys appear only when the result was pushed (wil-pull-request), so older histories see the
// same summary as before.
func (s *lifecycle) resultSummary() map[string]any {
	if s.published == nil || !s.published.Published {
		return map[string]any{"published": false}
	}
	o := s.published
	sum := map[string]any{"published": true, "branch": o.Branch, "head_commit": o.HeadCommit, "base_commit": o.BaseCommit,
		"change_set_id": o.ChangeSetID, "evidence_id": o.EvidenceID, "files": o.Files, "additions": o.Additions, "deletions": o.Deletions}
	if o.PushedBranch != "" {
		sum["pushed_branch"], sum["remote"] = o.PushedBranch, o.PushRemote
	} else if o.PushError != "" {
		sum["push_error"] = o.PushError
	}
	if pr := s.pullRequest; pr != nil {
		if pr.Opened {
			sum["pull_request"] = map[string]any{"number": pr.Number, "url": pr.URL, "state": pr.State, "repo": pr.Repo}
		} else if pr.Reason != "" {
			sum["pull_request_skipped"] = pr.Reason
		}
	}
	if pv := s.preview; pv != nil && pv.PreviewID != "" {
		// the console signs a viewer's access link at read time (reviews.preview with change_set_id)
		sum["preview"] = map[string]any{"preview_id": pv.PreviewID, "status": pv.Status, "framework": pv.Framework, "url": pv.URL, "change_set_id": pv.ChangeSetID, "commit": pv.Commit}
	}
	if m := s.mergedSummary(); m != nil {
		sum["merged"] = m
	} else if s.merge != nil && s.merge.Skipped {
		sum["merge_skipped"] = s.merge.Reason
	}
	return sum
}

// mergedSummary: {sha, at, method} of the merged result pull request (wil-merge-result); nil when not merged.
func (s *lifecycle) mergedSummary() map[string]any {
	if s.merge == nil || !s.merge.Merged {
		return nil
	}
	m := map[string]any{"sha": s.merge.Sha, "at": s.merge.MergedAt}
	if s.merge.MergeMethod != "" {
		m["method"] = s.merge.MergeMethod
	}
	if s.merge.AlreadyMerged {
		m["already_merged"] = true
	}
	return m
}

// mergeResult (wil-merge-result) merges THE result pull request once the release approval is granted, before the
// release gates. No PR (nothing pushed, not configured, PR skipped) ⇒ skipped with the reason recorded. The platform
// re-checks approvals + CI and the gateway merges (idempotent). Refused / failed ⇒ escalation retry | cancel | rework:
// retry merges again (after the PR was fixed / approved / CI went green); rework sends the item back to in_progress
// (changes_requested, like a release reviewer's request) for a rework run; anything else cancels.
func (s *lifecycle) mergeResult(ctx workflow.Context) error {
	s.merge = nil
	pr := s.pullRequest
	if pr == nil || !pr.Opened {
		reason := "no result pull request"
		switch {
		case pr != nil && pr.Reason != "":
			reason += " (" + pr.Reason + ")"
		case s.published == nil || !s.published.Published:
			reason += " (no integrated result was published)"
		case s.published.PushedBranch == "":
			reason += " (the result branch was not pushed to a remote)"
		}
		s.merge = &model.MergeResultOut{Skipped: true, Reason: reason}
		s.emit(ctx, "work_item.result_merge_skipped", map[string]any{"reason": reason})
		return nil
	}
	for {
		in := model.MergeResultIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, Repo: pr.Repo, Number: pr.Number, MergeMethod: s.opt.MergeMethod, Tier: s.tier}
		if s.published != nil {
			in.HeadCommit = s.published.HeadCommit
		}
		var out model.MergeResultOut
		err := workflow.ExecuteActivity(platformCtx(ctx), a.MergeResult, in).Get(ctx, &out)
		if err == nil && (out.Merged || out.Skipped) {
			s.merge = &out
			if out.Skipped {
				s.emit(ctx, "work_item.result_merge_skipped", map[string]any{"reason": out.Reason, "number": pr.Number})
			} // merged: the platform records it (change set → merged, event work_item.result_merged)
			return nil
		}
		reason := "result pull request #" + fmt.Sprint(pr.Number) + " could not be merged"
		if err != nil {
			reason += ": " + err.Error()
		} else if out.Reason != "" {
			reason += ": " + out.Reason
		}
		s.emit(ctx, "work_item.result_merge_failed", map[string]any{"reason": reason, "number": pr.Number, "url": pr.URL, "conflict": out.Conflict})
		inbox := s.escalate(ctx, s.in.WorkItemID, reason, map[string]any{"options": []string{"retry", "cancel", "rework"}, "recommended": "retry",
			"pull_request": map[string]any{"number": pr.Number, "url": pr.URL, "repo": pr.Repo}, "conflict": out.Conflict})
		if inbox == "" {
			return stop(model.StatusFailed, "%s (escalation could not be created)", reason)
		}
		p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "result merge")
		if err != nil {
			return err
		}
		d := p.Decision()
		if raw := strings.ToLower(strings.TrimSpace(p.Str("decision"))); raw == "rework" || raw == "changes_requested" {
			d = "rework"
		}
		switch d {
		case "retry", "approved":
			continue
		case "rework":
			_ = s.transitionWI(ctx, "in_progress", "changes_requested")
			s.emit(ctx, "release.changes_requested", map[string]any{"by": p.Actor, "comment": p.Str("comment"), "reason": reason})
			return stop(model.StatusChangesRequested, "%s; %s asked for rework: %s", reason, p.Actor, p.Str("comment"))
		default:
			return stop(model.StatusCancelled, "%s; %s chose %q", reason, p.Actor, d)
		}
	}
}
