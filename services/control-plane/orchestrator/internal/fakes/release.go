package fakes

import (
	"context"
	"fmt"
	"sync"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/structpb"
)

// SetReleasePass flips the work-item release gates verdict (thread-safe; used from delayed callbacks).
func (w *World) SetReleasePass(v bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.ReleasePass = v
}

// ReleaseWorld is the scriptable state of the fake platform ReleaseService (deployments).
type ReleaseWorld struct {
	mu sync.Mutex

	// --- script
	Plan             *platformv1.ReleaseRunPlan // returned by PrepareRelease (deployment id filled in)
	FrozenOnce       string                     // frozen_until on the first PrepareRelease only
	AutoApprove      bool                       // RequestReleaseApproval → auto_approved
	ApprovalDecision string                     // GetReleaseApproval decision (pending|approved|rejected|expired)
	Approvers        []string                   // GetReleaseApproval approvers (distinctness is checked by the workflow)
	RollbackStrategy string                     // plan of StartRollback (redeploy_previous | undeploy | none)
	FinalizeStatus   map[string]string          // work item → FinalizeWorkItems status
	Fail             map[string]error           // RPC name → error

	// --- recordings
	Transitions   []string // release status sequence ("to")
	Reasons       []string
	Logs          map[string][]*platformv1.DeploymentLogLine // deployment → lines (dedupe by seq)
	Evidence      []*platformv1.ProductionEvidenceRequest
	Rollbacks     []*platformv1.StartRollbackRequest
	Finished      []*platformv1.FinishRollbackRequest
	Finalized     [][]string
	Prepares      int
	Approvals     int
	ApprovalReads int // GetReleaseApproval calls
}

// NewReleaseWorld returns a ready, production, noop-driver plan with 2 approvers required.
func NewReleaseWorld() *ReleaseWorld {
	cfg, _ := structpb.NewStruct(map[string]any{"outcome": "succeed", "canary": map[string]any{"windowSec": 0}})
	return &ReleaseWorld{
		Plan: &platformv1.ReleaseRunPlan{
			ReleaseId: "rel_1", Version: "1.4.0", ProjectId: "p1", EnvironmentId: "env_prod", EnvironmentName: "production", EnvironmentKind: "production", Production: true,
			MaxTier: "T3", Driver: "noop", TargetConfig: cfg, Artifacts: []*platformv1.ReleaseArtifact{{Name: "api", Digest: "sha256:aaa"}},
			WorkItems: []*platformv1.ReleaseWorkItem{
				{WorkItemId: "WI-1", Title: "Reset password", Tier: "T3", Status: "releasing", GatesPassed: true},
				{WorkItemId: "WI-2", Title: "Docs", Tier: "T1", Status: "done", GatesPassed: true},
			},
			RollbackPlan:      &platformv1.RollbackPlan{Strategy: "redeploy_previous", ToReleaseId: "rel_0", ToVersion: "1.3.2", Artifacts: []*platformv1.ReleaseArtifact{{Name: "api", Digest: "sha256:000"}}},
			RequiredApprovals: 2, Ready: true, ReleaseStatus: "pending_approval", DeploymentStatus: "pending",
		},
		ApprovalDecision: "approved", Approvers: []string{"user:alice", "user:bob"}, RollbackStrategy: "redeploy_previous",
		FinalizeStatus: map[string]string{}, Fail: map[string]error{}, Logs: map[string][]*platformv1.DeploymentLogLine{},
	}
}

// SetConfig replaces the target config of the plan.
func (r *ReleaseWorld) SetConfig(m map[string]any) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.Plan.TargetConfig, _ = structpb.NewStruct(m)
}

// SetApproval scripts GetReleaseApproval (thread-safe).
func (r *ReleaseWorld) SetApproval(decision string, approvers ...string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ApprovalDecision, r.Approvers = decision, approvers
}

// Snapshot returns copies of the recordings.
func (r *ReleaseWorld) Snapshot() (transitions []string, evidence []*platformv1.ProductionEvidenceRequest, rollbacks []*platformv1.StartRollbackRequest, finished []*platformv1.FinishRollbackRequest) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string{}, r.Transitions...), append([]*platformv1.ProductionEvidenceRequest{}, r.Evidence...), append([]*platformv1.StartRollbackRequest{}, r.Rollbacks...), append([]*platformv1.FinishRollbackRequest{}, r.Finished...)
}

// LogLines returns the stored log lines of a deployment.
func (r *ReleaseWorld) LogLines(dep string) []*platformv1.DeploymentLogLine {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]*platformv1.DeploymentLogLine{}, r.Logs[dep]...)
}

func (r *ReleaseWorld) fail(name string) error { return r.Fail[name] }

// SetFail scripts (err != nil) or clears (nil) the failure of an RPC (thread-safe; used from delayed callbacks).
func (r *ReleaseWorld) SetFail(name string, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err == nil {
		delete(r.Fail, name)
		return
	}
	r.Fail[name] = err
}

// Release implements platformv1.ReleaseServiceServer over a ReleaseWorld.
type Release struct {
	platformv1.UnimplementedReleaseServiceServer
	R *ReleaseWorld
}

func (s Release) PrepareRelease(_ context.Context, in *platformv1.ReleaseRunRef) (*platformv1.ReleaseRunPlan, error) {
	s.R.mu.Lock()
	defer s.R.mu.Unlock()
	if err := s.R.fail("PrepareRelease"); err != nil {
		return nil, err
	}
	s.R.Prepares++
	p := cloneProto(s.R.Plan)
	p.DeploymentId, p.ReleaseId = in.GetDeploymentId(), in.GetReleaseId()
	if s.R.Prepares == 1 && s.R.FrozenOnce != "" {
		p.FrozenUntil = s.R.FrozenOnce
	}
	return p, nil
}

func (s Release) TransitionRelease(_ context.Context, in *platformv1.ReleaseTransition) (*commonv1.Error, error) {
	s.R.mu.Lock()
	defer s.R.mu.Unlock()
	if err := s.R.fail("TransitionRelease"); err != nil {
		return nil, err
	}
	if n := len(s.R.Transitions); n > 0 && s.R.Transitions[n-1] == in.GetTo() {
		return &commonv1.Error{}, nil // idempotent
	}
	s.R.Transitions = append(s.R.Transitions, in.GetTo())
	s.R.Reasons = append(s.R.Reasons, in.GetReason())
	return &commonv1.Error{}, nil
}

func (s Release) RequestReleaseApproval(_ context.Context, in *platformv1.ReleaseRunRef) (*platformv1.ReleaseApprovalRef, error) {
	s.R.mu.Lock()
	defer s.R.mu.Unlock()
	s.R.Approvals++
	if s.R.AutoApprove {
		return &platformv1.ReleaseApprovalRef{AutoApproved: true}, nil
	}
	return &platformv1.ReleaseApprovalRef{InboxItemId: "q-" + in.GetDeploymentId(), ApprovalId: "ap-" + in.GetDeploymentId(), RequiredApprovals: s.R.Plan.GetRequiredApprovals(), PackageHash: "pkg"}, nil
}

func (s Release) GetReleaseApproval(_ context.Context, _ *platformv1.ReleaseApprovalQuery) (*platformv1.ReleaseApprovalStatus, error) {
	s.R.mu.Lock()
	defer s.R.mu.Unlock()
	s.R.ApprovalReads++
	if err := s.R.fail("GetReleaseApproval"); err != nil {
		return nil, err
	}
	return &platformv1.ReleaseApprovalStatus{Decision: s.R.ApprovalDecision, Approvers: append([]string{}, s.R.Approvers...), RequiredApprovals: s.R.Plan.GetRequiredApprovals()}, nil
}

func (s Release) AppendDeploymentLogs(_ context.Context, in *platformv1.DeploymentLogs) (*commonv1.Error, error) {
	s.R.mu.Lock()
	defer s.R.mu.Unlock()
	seen := map[int64]bool{}
	for _, l := range s.R.Logs[in.GetDeploymentId()] {
		seen[l.GetSeq()] = true
	}
	for _, l := range in.GetLines() {
		if !seen[l.GetSeq()] {
			s.R.Logs[in.GetDeploymentId()] = append(s.R.Logs[in.GetDeploymentId()], l)
		}
	}
	return &commonv1.Error{}, nil
}

func (s Release) RecordProductionEvidence(_ context.Context, in *platformv1.ProductionEvidenceRequest) (*platformv1.ProductionEvidenceResult, error) {
	s.R.mu.Lock()
	defer s.R.mu.Unlock()
	if err := s.R.fail("RecordProductionEvidence"); err != nil {
		return nil, err
	}
	s.R.Evidence = append(s.R.Evidence, in)
	method := in.GetKind()
	if method == "smoke" && s.R.Plan.GetProduction() {
		method = "production_smoke"
	}
	var wis []string
	for _, w := range s.R.Plan.GetWorkItems() {
		wis = append(wis, w.GetWorkItemId())
	}
	return &platformv1.ProductionEvidenceResult{EvidenceId: fmt.Sprintf("ev_%s_%d", in.GetKind(), len(s.R.Evidence)), Method: method, WorkItemIds: wis, EvidenceVersion: 1}, nil
}

func (s Release) StartRollback(_ context.Context, in *platformv1.StartRollbackRequest) (*platformv1.RollbackRun, error) {
	s.R.mu.Lock()
	defer s.R.mu.Unlock()
	if err := s.R.fail("StartRollback"); err != nil {
		return nil, err
	}
	s.R.Rollbacks = append(s.R.Rollbacks, in)
	plan := cloneProto(s.R.Plan.GetRollbackPlan())
	plan.Strategy = s.R.RollbackStrategy
	return &platformv1.RollbackRun{RollbackId: "rb_" + in.GetDeploymentId(), RollbackDeploymentId: "dep_rb_" + in.GetDeploymentId(), Plan: plan, Driver: s.R.Plan.GetDriver(), TargetConfig: s.R.Plan.GetTargetConfig(), EnvironmentId: s.R.Plan.GetEnvironmentId()}, nil
}

func (s Release) FinishRollback(_ context.Context, in *platformv1.FinishRollbackRequest) (*commonv1.Error, error) {
	s.R.mu.Lock()
	defer s.R.mu.Unlock()
	if err := s.R.fail("FinishRollback"); err != nil {
		return nil, err
	}
	s.R.Finished = append(s.R.Finished, in)
	if in.GetSucceeded() {
		s.R.Transitions = append(s.R.Transitions, "rolled_back")
	}
	return &commonv1.Error{}, nil
}

func (s Release) FinalizeWorkItems(_ context.Context, in *platformv1.FinalizeWorkItemsRequest) (*platformv1.FinalizeWorkItemsResult, error) {
	s.R.mu.Lock()
	defer s.R.mu.Unlock()
	s.R.Finalized = append(s.R.Finalized, append([]string{}, in.GetWorkItemIds()...))
	out := &platformv1.FinalizeWorkItemsResult{}
	for _, id := range in.GetWorkItemIds() {
		st := s.R.FinalizeStatus[id]
		if st == "" {
			st = "done"
		}
		out.Items = append(out.Items, &platformv1.WorkItemFinalization{WorkItemId: id, Status: st})
	}
	return out, nil
}

func cloneProto[T proto.Message](m T) T { return proto.Clone(m).(T) }
