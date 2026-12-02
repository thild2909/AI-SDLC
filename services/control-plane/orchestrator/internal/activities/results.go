package activities

import (
	"context"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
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
		Deletions: r.GetDeletions(), Reason: r.GetReason()}, nil
}
