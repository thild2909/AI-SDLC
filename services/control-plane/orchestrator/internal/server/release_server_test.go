package server

import (
	"context"
	"testing"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	orchestratorv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/orchestrator/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
	enumspb "go.temporal.io/api/enums/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func relReq() *orchestratorv1.StartReleaseRequest {
	return &orchestratorv1.StartReleaseRequest{Scope: &commonv1.TenantScope{TenantId: "acme", ProjectId: "p1", Principal: "user:rm"}, ReleaseId: "rel_1", DeploymentId: "dep_1"}
}

func TestStartReleaseIdempotentPerDeployment(t *testing.T) {
	f := newFake()
	s := &Server{Temporal: f}
	ctx := context.Background()
	a, err := s.StartRelease(ctx, relReq())
	require.NoError(t, err)
	require.Equal(t, "rel-acme-dep_1", a.GetWorkflowId())
	o := f.started["rel-acme-dep_1"]
	require.Equal(t, enumspb.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE, o.WorkflowIDReusePolicy)
	require.Equal(t, enumspb.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING, o.WorkflowIDConflictPolicy)
	require.Equal(t, "acme", o.Memo[memoTenant])
	b, err := s.StartRelease(ctx, relReq())
	require.NoError(t, err)
	require.Equal(t, a.GetRunId(), b.GetRunId())
	r := relReq()
	r.DeploymentId = ""
	_, err = s.StartRelease(ctx, r)
	require.Equal(t, codes.InvalidArgument, status.Code(err))
}

func TestReleaseSignalsAllowlistAndTenant(t *testing.T) {
	f := newFake()
	s := &Server{Temporal: f}
	ctx := context.Background()
	ref, _ := s.StartRelease(ctx, relReq())
	for _, n := range []string{model.SignalApprovalDecided, model.SignalRollback, model.SignalCancel} {
		e, err := s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: ref, Name: n, Actor: "user:rm"})
		require.NoError(t, err)
		require.Equal(t, commonv1.ErrorCode_ERROR_CODE_UNSPECIFIED, e.GetCode(), n)
	}
	e, _ := s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: ref, Name: model.SignalSpecApproved, Actor: "user:rm"})
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, e.GetCode(), "lifecycle signals are not release signals")
	e, _ = s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: ref, Name: model.SignalRollback, Actor: "agent:sre"})
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, e.GetCode())
	e, _ = s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: &orchestratorv1.WorkflowRef{TenantId: "evil", WorkflowId: "rel-acme-dep_1"}, Name: model.SignalCancel, Actor: "user:x"})
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, e.GetCode())
	e, _ = s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: &orchestratorv1.WorkflowRef{TenantId: "acme", WorkflowId: "xyz-acme-dep_1"}, Name: model.SignalCancel, Actor: "user:x"})
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, e.GetCode(), "unknown prefix")

	f.state = model.ReleaseDescribe{Phase: model.RelPhaseApproval, Status: model.RelPendingApproval, PendingSignals: []string{model.SignalApprovalDecided}, Version: "1.2.0", RequiredApprovals: 2}
	st, err := s.Describe(ctx, ref)
	require.NoError(t, err)
	require.Equal(t, model.RelPhaseApproval, st.GetPhase())
	require.Equal(t, "1.2.0", st.GetDetail().AsMap()["version"])
}

func TestRequestRollbackSignalsRunningOrStartsRollbackWorkflow(t *testing.T) {
	f := newFake()
	s := &Server{Temporal: f}
	ctx := context.Background()
	_, _ = s.StartRelease(ctx, relReq())
	req := &orchestratorv1.RollbackReleaseRequest{Scope: &commonv1.TenantScope{TenantId: "acme", ProjectId: "p1"}, ReleaseId: "rel_1", DeploymentId: "dep_1", Reason: "error spike", Actor: "user:sre"}

	f.running["rel-acme-dep_1"] = true
	ref, err := s.RequestRollback(ctx, req)
	require.NoError(t, err)
	require.Equal(t, "rel-acme-dep_1", ref.GetWorkflowId())
	require.Equal(t, []string{model.SignalRollback}, f.signals)
	require.Equal(t, "error spike", f.payloads[0].Data["reason"])
	require.Equal(t, "user:sre", f.payloads[0].Actor)

	f.running["rel-acme-dep_1"] = false // finished → RollbackWorkflow
	ref, err = s.RequestRollback(ctx, req)
	require.NoError(t, err)
	require.Equal(t, "rb-acme-dep_1", ref.GetWorkflowId())
	in := f.started["rb-acme-dep_1"]
	require.Equal(t, "acme", in.Memo[memoTenant])

	req2 := &orchestratorv1.RollbackReleaseRequest{Scope: req.Scope, ReleaseId: "rel_1", DeploymentId: "dep_never", Actor: "user:sre"}
	ref, err = s.RequestRollback(ctx, req2)
	require.NoError(t, err)
	require.Equal(t, "rb-acme-dep_never", ref.GetWorkflowId(), "no release workflow → rollback workflow")

	req.Actor = "system:bot"
	_, err = s.RequestRollback(ctx, req)
	require.Equal(t, codes.PermissionDenied, status.Code(err))
	req.Actor = ""
	_, err = s.RequestRollback(ctx, req)
	require.Equal(t, codes.InvalidArgument, status.Code(err))
}
