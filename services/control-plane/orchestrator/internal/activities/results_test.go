package activities

import (
	"context"
	"testing"

	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"google.golang.org/grpc"
)

type fakeHarnessPublish struct {
	got *harnessv1.PublishResultRequest
}

func (f *fakeHarnessPublish) PublishResult(_ context.Context, in *harnessv1.PublishResultRequest, _ ...grpc.CallOption) (*harnessv1.PublishResultResponse, error) {
	f.got = in
	return &harnessv1.PublishResultResponse{Published: true, Branch: "refs/heads/wi/wi-1", HeadCommit: "h", BaseCommit: "b", EvidenceId: "ev_1",
		Files: []string{"a", "b"}, Additions: 3, Deletions: 1}, nil
}

func TestHarnessResultsMapsRequestAndResponse(t *testing.T) {
	f := &fakeHarnessPublish{}
	out, err := HarnessResults{C: f}.PublishResult(context.Background(), model.PublishResultIn{Scope: model.Scope{TenantID: "acme", ProjectID: "p"},
		WorkItemID: "wi-1", Title: "Login", BaseCommit: "b", Heads: []model.ResultHead{{TaskID: "T1", PlatformID: "t_1", Role: "developer", HeadCommit: "h1"}}})
	if err != nil {
		t.Fatal(err)
	}
	if f.got.GetScope().GetTenantId() != "acme" || f.got.GetWorkItemId() != "wi-1" || len(f.got.GetHeads()) != 1 || f.got.GetHeads()[0].GetPlatformTaskId() != "t_1" {
		t.Fatalf("request %+v", f.got)
	}
	if !out.Published || out.Files != 2 || out.EvidenceID != "ev_1" || out.Additions != 3 || out.Branch != "refs/heads/wi/wi-1" {
		t.Fatalf("out %+v", out)
	}
}

type fakePushPublish struct{}

func (fakePushPublish) PublishResult(_ context.Context, _ *harnessv1.PublishResultRequest, _ ...grpc.CallOption) (*harnessv1.PublishResultResponse, error) {
	return &harnessv1.PublishResultResponse{Published: true, HeadCommit: "h", Files: []string{"a"}, PushedBranch: "msn/wi-wi-1", PushRemote: "https://github.com/acme/app.git",
		DefaultBranch: "main", PushError: "", PushSkippedReason: ""}, nil
}

func TestHarnessResultsMapsPush(t *testing.T) {
	out, err := HarnessResults{C: fakePushPublish{}}.PublishResult(context.Background(), model.PublishResultIn{WorkItemID: "wi-1"})
	if err != nil || out.PushedBranch != "msn/wi-wi-1" || out.PushRemote != "https://github.com/acme/app.git" || out.DefaultBranch != "main" {
		t.Fatalf("%v %+v", err, out)
	}
}

type fakePRs struct {
	got *platformv1.ResultPullRequestRequest
}

func (f *fakePRs) OpenResultPullRequest(_ context.Context, in *platformv1.ResultPullRequestRequest, _ ...grpc.CallOption) (*platformv1.ResultPullRequest, error) {
	f.got = in
	return &platformv1.ResultPullRequest{Opened: true, Number: 9, Url: "https://github.com/acme/app/pull/9", State: "open", Repo: "acme/app", Created: true}, nil
}

func TestOpenPullRequestActivity(t *testing.T) {
	a := &Activities{}
	out, err := a.OpenPullRequest(context.Background(), model.PullRequestIn{WorkItemID: "wi-1", Branch: "msn/wi-wi-1"})
	if err != nil || out.Opened || !out.NotConfigured {
		t.Fatalf("no client ⇒ not configured: %v %+v", err, out)
	}
	f := &fakePRs{}
	a = &Activities{C: Clients{PullRequests: f}}
	out, err = a.OpenPullRequest(context.Background(), model.PullRequestIn{Scope: model.Scope{TenantID: "acme"}, WorkItemID: "wi-1", Title: "Login",
		Remote: "https://github.com/acme/app.git", Branch: "msn/wi-wi-1", BaseBranch: "main", HeadCommit: "h"})
	if err != nil || !out.Opened || out.Number != 9 || out.URL != "https://github.com/acme/app/pull/9" || !out.Created || out.Repo != "acme/app" {
		t.Fatalf("%v %+v", err, out)
	}
	if f.got.GetScope().GetTenantId() != "acme" || f.got.GetBranch() != "msn/wi-wi-1" || f.got.GetBaseBranch() != "main" || f.got.GetRemote() != "https://github.com/acme/app.git" || f.got.GetTitle() != "Login" {
		t.Fatalf("request %+v", f.got)
	}
}

type fakeMerger struct {
	got *platformv1.MergeResultPullRequestRequest
}

func (f *fakeMerger) MergeResultPullRequest(_ context.Context, in *platformv1.MergeResultPullRequestRequest, _ ...grpc.CallOption) (*platformv1.MergeResultPullRequestResponse, error) {
	f.got = in
	return &platformv1.MergeResultPullRequestResponse{Merged: true, Sha: "m1", MergedAt: "2026-12-02T12:00:00Z", MergeMethod: "squash", Number: in.GetNumber(), Repo: in.GetRepo()}, nil
}

func TestMergeResultActivity(t *testing.T) {
	a := &Activities{}
	out, err := a.MergeResult(context.Background(), model.MergeResultIn{WorkItemID: "wi-1", Number: 9})
	if err != nil || out.Merged || !out.Skipped || out.Reason == "" {
		t.Fatalf("no client ⇒ skipped: %v %+v", err, out)
	}
	f := &fakeMerger{}
	a = &Activities{C: Clients{Merger: f}}
	out, err = a.MergeResult(context.Background(), model.MergeResultIn{Scope: model.Scope{TenantID: "acme"}, WorkItemID: "wi-1", Repo: "acme/app", Number: 9, HeadCommit: "h", MergeMethod: "rebase", Tier: "T2"})
	if err != nil || !out.Merged || out.Sha != "m1" || out.MergedAt != "2026-12-02T12:00:00Z" || out.Number != 9 {
		t.Fatalf("%v %+v", err, out)
	}
	if f.got.GetScope().GetTenantId() != "acme" || f.got.GetRepo() != "acme/app" || f.got.GetNumber() != 9 || f.got.GetHeadCommit() != "h" || f.got.GetMergeMethod() != "rebase" || f.got.GetTier().String() != "RISK_TIER_T2" {
		t.Fatalf("request %+v", f.got)
	}
}
