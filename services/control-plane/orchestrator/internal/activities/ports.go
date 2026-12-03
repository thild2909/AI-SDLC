package activities

import (
	"context"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/structpb"
)

// Ports are the narrow interfaces the activities depend on. The generated gRPC clients satisfy them directly
// (same method signatures), and tests can substitute fakes.

type Intelligence interface {
	AssessRisk(ctx context.Context, in *aiv1.AssessRiskRequest, opts ...grpc.CallOption) (*aiv1.RiskAssessment, error)
	Clarify(ctx context.Context, in *aiv1.ClarifyRequest, opts ...grpc.CallOption) (*aiv1.ClarifyResponse, error)
	DraftSpec(ctx context.Context, in *aiv1.DraftSpecRequest, opts ...grpc.CallOption) (*aiv1.SpecDraft, error)
	PlanWork(ctx context.Context, in *aiv1.PlanWorkRequest, opts ...grpc.CallOption) (*aiv1.WorkPlan, error)
	ReplaySpec(ctx context.Context, in *aiv1.ReplaySpecRequest, opts ...grpc.CallOption) (*aiv1.ReplayResult, error)
	Discover(ctx context.Context, in *aiv1.DiscoverRequest, opts ...grpc.CallOption) (*aiv1.DiscoveryBrief, error)
}

type AgentGraph interface {
	RunFeatureGraph(ctx context.Context, in *aiv1.RunGraphRequest, opts ...grpc.CallOption) (*aiv1.GraphRun, error)
	GetGraphRun(ctx context.Context, in *aiv1.GraphRunRef, opts ...grpc.CallOption) (*aiv1.GraphRun, error)
	ResumeGraph(ctx context.Context, in *aiv1.ResumeGraphRequest, opts ...grpc.CallOption) (*aiv1.GraphRun, error)
}

type Memory interface {
	Consolidate(ctx context.Context, in *aiv1.ConsolidateRequest, opts ...grpc.CallOption) (*aiv1.ConsolidateResponse, error)
}

type Work interface {
	TransitionWorkItem(ctx context.Context, in *platformv1.WorkItemTransition, opts ...grpc.CallOption) (*commonv1.Error, error)
	UpsertPlan(ctx context.Context, in *platformv1.UpsertPlanRequest, opts ...grpc.CallOption) (*structpb.Struct, error)
	TransitionTask(ctx context.Context, in *platformv1.TaskTransition, opts ...grpc.CallOption) (*commonv1.Error, error)
	ClaimTask(ctx context.Context, in *platformv1.ClaimTaskRequest, opts ...grpc.CallOption) (*platformv1.ClaimTaskResponse, error)
	ValidateFencing(ctx context.Context, in *platformv1.ValidateFencingRequest, opts ...grpc.CallOption) (*platformv1.ValidateFencingResponse, error)
}

type Evidence interface {
	Record(ctx context.Context, in *platformv1.RecordEvidenceRequest, opts ...grpc.CallOption) (*platformv1.EvidenceRef, error)
	EvaluateGates(ctx context.Context, in *platformv1.GatesRequest, opts ...grpc.CallOption) (*platformv1.GatesResult, error)
}

type Inbox interface {
	Ask(ctx context.Context, in *platformv1.AskRequest, opts ...grpc.CallOption) (*platformv1.InboxItemRef, error)
	RequestApproval(ctx context.Context, in *platformv1.ApprovalRequest, opts ...grpc.CallOption) (*platformv1.InboxItemRef, error)
	Escalate(ctx context.Context, in *platformv1.EscalateRequest, opts ...grpc.CallOption) (*platformv1.InboxItemRef, error)
}

type Events interface {
	Append(ctx context.Context, in *commonv1.EventEnvelope, opts ...grpc.CallOption) (*commonv1.EventEnvelope, error)
}

// ResultPublisher publishes a work item's result: merges the task heads into refs/heads/wi/<work item> of the work
// item's integration repository (owned by the harness: <root>/<tenant>/_wi/<work item>.git), records the work-item
// workspace_diff evidence and upserts its change set. To be backed by HarnessService.PublishResult (see
// orchestrator README "Result publishing"); nil ⇒ the PublishResult activity reports "not configured".
type ResultPublisher interface {
	PublishResult(ctx context.Context, in model.PublishResultIn) (model.PublishResultOut, error)
}

// PullRequests opens the work item result pull request (platform WorkService.OpenResultPullRequest; the generated
// WorkService client satisfies it). nil ⇒ the OpenPullRequest activity reports "not configured".
type PullRequests interface {
	OpenResultPullRequest(ctx context.Context, in *platformv1.ResultPullRequestRequest, opts ...grpc.CallOption) (*platformv1.ResultPullRequest, error)
}

// ResultMerger merges the work item result pull request (platform WorkService.MergeResultPullRequest, wil-merge-result;
// the generated WorkService client satisfies it). nil ⇒ the MergeResult activity reports "skipped: not configured".
type ResultMerger interface {
	MergeResultPullRequest(ctx context.Context, in *platformv1.MergeResultPullRequestRequest, opts ...grpc.CallOption) (*platformv1.MergeResultPullRequestResponse, error)
}

// ResultPreviews builds and runs the work item result in the preview sandbox (platform WorkService.PrepareResultPreview,
// wil-preview-gate; the generated WorkService client satisfies it). nil ⇒ "not configured" (nothing to gate on).
type ResultPreviews interface {
	PrepareResultPreview(ctx context.Context, in *platformv1.ResultPreviewRequest, opts ...grpc.CallOption) (*platformv1.ResultPreviewResponse, error)
}

// Clients bundles every port.
type Clients struct {
	Intelligence Intelligence
	Graph        AgentGraph
	Memory       Memory
	Work         Work
	Evidence     Evidence
	Inbox        Inbox
	Events       Events
	// Release is the platform ReleaseService (deployments); nil when not wired.
	Release platformv1.ReleaseServiceClient
	// Results publishes the work item result (harness); nil when not wired.
	Results ResultPublisher
	// PullRequests opens the result pull request (platform); nil when not wired.
	PullRequests PullRequests
	// Merger merges the result pull request (platform); nil when not wired.
	Merger ResultMerger
	// Previews runs the result in the preview sandbox (platform); nil when not wired.
	Previews ResultPreviews
	// Projects is the platform ProjectRunService (ProjectLifecycle steps); nil when not wired.
	Projects platformv1.ProjectRunServiceClient
	// DelegatedTasks registers delegated child tasks on the platform; nil ⇒ delegation is refused (see delegation.go).
	DelegatedTasks DelegatedTasks
	// Sessions runs delegated child tasks on the harness (HarnessService); nil ⇒ delegation is refused.
	Sessions Sessions
}

// NewGRPCClients wires the generated clients on the given connections (ai = Python service, platform = TS).
func NewGRPCClients(ai, platform grpc.ClientConnInterface) Clients {
	return Clients{
		Intelligence: aiv1.NewIntelligenceServiceClient(ai),
		Graph:        aiv1.NewAgentGraphServiceClient(ai),
		Memory:       aiv1.NewMemoryServiceClient(ai),
		Work:         platformv1.NewWorkServiceClient(platform),
		Evidence:     platformv1.NewEvidenceServiceClient(platform),
		Inbox:        platformv1.NewInboxServiceClient(platform),
		Events:       platformv1.NewEventServiceClient(platform),
		Release:      platformv1.NewReleaseServiceClient(platform),
		PullRequests: platformv1.NewWorkServiceClient(platform),
		Merger:       platformv1.NewWorkServiceClient(platform),
		Previews:     platformv1.NewWorkServiceClient(platform),
		Projects:     platformv1.NewProjectRunServiceClient(platform),
		// agent self-delegation: child tasks are registered on the platform (WorkService.AddDelegatedTask); delegation
		// still needs Sessions (MSN_HARNESS_ADDR) and MSN_WI_DELEGATION=on to be used.
		DelegatedTasks: NewPlatformDelegatedTasks(platform),
	}
}
