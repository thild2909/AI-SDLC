package activities

import (
	"context"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"google.golang.org/grpc"
)

// HarnessPublishClient is the part of the generated HarnessService client the result publisher uses.
type HarnessPublishClient interface {
	PublishResult(ctx context.Context, in *harnessv1.PublishResultRequest, opts ...grpc.CallOption) (*harnessv1.PublishResultResponse, error)
}

// HarnessResults implements ResultPublisher with HarnessService.PublishResult.
type HarnessResults struct{ C HarnessPublishClient }

// NewHarnessResults wires the generated client on a harness-runner connection.
func NewHarnessResults(conn grpc.ClientConnInterface) HarnessResults {
	return HarnessResults{C: harnessv1.NewHarnessServiceClient(conn)}
}

func (h HarnessResults) PublishResult(ctx context.Context, in model.PublishResultIn) (model.PublishResultOut, error) {
	req := &harnessv1.PublishResultRequest{
		Scope:      &commonv1.TenantScope{TenantId: in.Scope.TenantID, ProjectId: in.Scope.ProjectID, Principal: in.Scope.Principal},
		WorkItemId: in.WorkItemID, Title: in.Title, RepoRef: in.RepoRef, BaseCommit: in.BaseCommit,
	}
	for _, x := range in.Heads {
		req.Heads = append(req.Heads, &harnessv1.ResultHead{TaskId: x.TaskID, PlatformTaskId: x.PlatformID, Role: x.Role, HeadCommit: x.HeadCommit})
	}
	r, err := h.C.PublishResult(ctx, req)
	if err != nil {
		return model.PublishResultOut{}, err
	}
	return model.PublishResultOut{Published: r.GetPublished(), Branch: r.GetBranch(), HeadCommit: r.GetHeadCommit(), BaseCommit: r.GetBaseCommit(),
		EvidenceID: r.GetEvidenceId(), ChangeSetID: r.GetChangeSetId(), Files: int32(len(r.GetFiles())), Additions: r.GetAdditions(),
		Deletions: r.GetDeletions(), Reason: r.GetReason(), PushedBranch: r.GetPushedBranch(), PushRemote: r.GetPushRemote(), PushError: r.GetPushError(),
		PushSkipped: r.GetPushSkippedReason(), DefaultBranch: r.GetDefaultBranch()}, nil
}

// OpenPullRequest → WorkService.OpenResultPullRequest (platform → Tool Gateway pr.publish_result): open or reuse THE
// pull request of the work item's pushed result branch (wil-pull-request). Not configured ⇒ NotConfigured (no error);
// policy / GitHub outcomes come back in-band (Opened=false + Reason). Idempotent: the gateway reuses the open PR.
func (a *Activities) OpenPullRequest(ctx context.Context, in model.PullRequestIn) (model.PullRequestOut, error) {
	if a.C.PullRequests == nil {
		return model.PullRequestOut{Reason: "pull request client not configured (WorkService.OpenResultPullRequest)", NotConfigured: true}, a.done("OpenPullRequest", nil)
	}
	r, err := a.C.PullRequests.OpenResultPullRequest(ctx, &platformv1.ResultPullRequestRequest{
		Scope: scopePB(in.Scope), WorkItemId: in.WorkItemID, Remote: in.Remote, Branch: in.Branch, BaseBranch: in.BaseBranch, HeadCommit: in.HeadCommit, Title: in.Title,
	})
	if err != nil {
		return model.PullRequestOut{}, a.done("OpenPullRequest", Classify("OpenPullRequest", err))
	}
	return model.PullRequestOut{Opened: r.GetOpened(), Number: r.GetNumber(), URL: r.GetUrl(), State: r.GetState(), Repo: r.GetRepo(), Created: r.GetCreated(),
		Reason: r.GetSkippedReason()}, a.done("OpenPullRequest", nil)
}

// MergeResult → WorkService.MergeResultPullRequest (platform → Tool Gateway pr.merge_result): merge THE result pull
// request after the release approval (wil-merge-result). Not configured ⇒ Skipped (no error); refusals (approvals, CI,
// conflict) come back in-band (Merged=false, Skipped=false, Reason). Idempotent: an already merged PR is Merged.
func (a *Activities) MergeResult(ctx context.Context, in model.MergeResultIn) (model.MergeResultOut, error) {
	if a.C.Merger == nil {
		return model.MergeResultOut{Skipped: true, Reason: "result merge client not configured (WorkService.MergeResultPullRequest)"}, a.done("MergeResult", nil)
	}
	r, err := a.C.Merger.MergeResultPullRequest(ctx, &platformv1.MergeResultPullRequestRequest{
		Scope: scopePB(in.Scope), WorkItemId: in.WorkItemID, Repo: in.Repo, Number: in.Number, HeadCommit: in.HeadCommit, MergeMethod: in.MergeMethod, Tier: in.Tier.Proto(),
	})
	if err != nil {
		return model.MergeResultOut{}, a.done("MergeResult", Classify("MergeResult", err))
	}
	return model.MergeResultOut{Merged: r.GetMerged(), AlreadyMerged: r.GetAlreadyMerged(), Sha: r.GetSha(), MergedAt: r.GetMergedAt(), MergeMethod: r.GetMergeMethod(),
		Skipped: r.GetSkipped(), Reason: r.GetReason(), Conflict: r.GetConflict(), Number: r.GetNumber(), URL: r.GetUrl(), Repo: r.GetRepo()}, a.done("MergeResult", nil)
}

// AwaitResultPreview (wil-preview-gate): start the preview of the integrated result and wait (heartbeating) until it
// runs, fails, or Timeout passes. Starting is idempotent per commit; a preview the runner lost (restart, idle stop) is
// started again. Not configured / cannot run / change set still pending at the deadline come back in-band.
func (a *Activities) AwaitResultPreview(ctx context.Context, in model.ResultPreviewIn) (model.ResultPreviewOut, error) {
	if a.C.Previews == nil {
		return model.ResultPreviewOut{Reason: "preview client not configured (WorkService.PrepareResultPreview)"}, a.done("AwaitResultPreview", nil)
	}
	poll := in.Poll
	if poll <= 0 {
		poll = 5 * time.Second
	}
	sleep := a.Sleep
	if sleep == nil {
		sleep = func(ctx context.Context, d time.Duration) error {
			t := time.NewTimer(d)
			defer t.Stop()
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-t.C:
				return nil
			}
		}
	}
	var waited time.Duration
	for {
		r, err := a.C.Previews.PrepareResultPreview(ctx, &platformv1.ResultPreviewRequest{Scope: scopePB(in.Scope), WorkItemId: in.WorkItemID, HeadCommit: in.HeadCommit, Start: true})
		if err != nil {
			return model.ResultPreviewOut{}, a.done("AwaitResultPreview", Classify("AwaitResultPreview", err))
		}
		out := model.ResultPreviewOut{Configured: r.GetConfigured(), CanRun: r.GetCanRun(), Pending: r.GetPending(), Reason: r.GetReason(), ChangeSetID: r.GetChangeSetId(),
			Commit: r.GetCommit(), PreviewID: r.GetPreviewId(), Status: r.GetStatus(), Framework: r.GetFramework(), Error: r.GetError(), Logs: r.GetLogs(), URL: r.GetUrl()}
		done := !out.Configured || (!out.CanRun && !out.Pending) || out.Status == "ready" || out.Status == "failed"
		if done {
			return out, a.done("AwaitResultPreview", nil)
		}
		if in.Timeout > 0 && waited >= in.Timeout {
			out.TimedOut = true
			return out, a.done("AwaitResultPreview", nil)
		}
		recordHeartbeat(ctx, map[string]any{"status": out.Status, "pending": out.Pending, "waited_s": int(waited.Seconds())})
		if err := sleep(ctx, poll); err != nil {
			return model.ResultPreviewOut{}, err
		}
		waited += poll
	}
}
