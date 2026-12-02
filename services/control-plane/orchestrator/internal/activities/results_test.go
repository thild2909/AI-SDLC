package activities

import (
	"context"
	"testing"

	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"google.golang.org/grpc"
)

type fakeHarnessPublish struct{ got *harnessv1.PublishResultRequest }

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
