package server

import (
	"context"
	"testing"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	orchestratorv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/orchestrator/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
	commonpb "go.temporal.io/api/common/v1"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	workflowpb "go.temporal.io/api/workflow/v1"
	"go.temporal.io/api/workflowservice/v1"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/converter"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"
)

type run struct {
	client.WorkflowRun // unimplemented methods panic; only the ids are used
	id, runID          string
}

func (r run) GetID() string    { return r.id }
func (r run) GetRunID() string { return r.runID }

type fakeTemporal struct {
	started  map[string]client.StartWorkflowOptions
	closed   map[string]bool
	tenants  map[string]string
	signals  []string
	payloads []model.SignalPayload
	state    any
	running  map[string]bool
	// lastInput: the input of the last rework start
	lastInput any
}

func newFake() *fakeTemporal {
	return &fakeTemporal{started: map[string]client.StartWorkflowOptions{}, closed: map[string]bool{}, tenants: map[string]string{}, running: map[string]bool{}}
}

func (f *fakeTemporal) ExecuteWorkflow(_ context.Context, o client.StartWorkflowOptions, wf any, args ...any) (client.WorkflowRun, error) {
	if o.WorkflowIDReusePolicy == enumspb.WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE {
		// rework: a new run only once the previous one closed; a running id is a conflict (FAIL)
		if _, ok := f.started[o.ID]; ok && !f.closed[o.ID] {
			return nil, serviceerror.NewWorkflowExecutionAlreadyStarted("running", "", "run-1")
		}
		f.started[o.ID] = o
		f.tenants[o.ID] = o.Memo[memoTenant].(string)
		if len(args) > 0 {
			f.lastInput = args[0]
		}
		return run{id: o.ID, runID: "run-rework"}, nil
	}
	if f.closed[o.ID] {
		return nil, serviceerror.NewWorkflowExecutionAlreadyStarted("closed", "", "run-old")
	}
	if _, ok := f.started[o.ID]; !ok { // USE_EXISTING: same run for a running id
		f.started[o.ID] = o
		f.tenants[o.ID] = o.Memo[memoTenant].(string)
	}
	return run{id: o.ID, runID: "run-1"}, nil
}

func (f *fakeTemporal) SignalWorkflow(_ context.Context, id, _ string, name string, arg any) error {
	if _, ok := f.tenants[id]; !ok {
		return serviceerror.NewNotFound("no such workflow")
	}
	f.signals = append(f.signals, name)
	f.payloads = append(f.payloads, arg.(model.SignalPayload))
	return nil
}

func (f *fakeTemporal) QueryWorkflow(context.Context, string, string, string, ...any) (converter.EncodedValue, error) {
	p, _ := converter.GetDefaultDataConverter().ToPayloads(f.state)
	return encoded{p: p}, nil
}

type encoded struct{ p *commonpb.Payloads }

func (e encoded) HasValue() bool  { return true }
func (e encoded) Get(v any) error { return converter.GetDefaultDataConverter().FromPayloads(e.p, v) }

func (f *fakeTemporal) DescribeWorkflowExecution(_ context.Context, id, _ string) (*workflowservice.DescribeWorkflowExecutionResponse, error) {
	tenant, ok := f.tenants[id]
	if !ok && !f.closed[id] {
		return nil, serviceerror.NewNotFound("no such workflow")
	}
	if !ok {
		tenant = "acme"
	}
	p, _ := converter.GetDefaultDataConverter().ToPayload(tenant)
	st := enumspb.WORKFLOW_EXECUTION_STATUS_COMPLETED
	if f.running[id] {
		st = enumspb.WORKFLOW_EXECUTION_STATUS_RUNNING
	}
	return &workflowservice.DescribeWorkflowExecutionResponse{WorkflowExecutionInfo: &workflowpb.WorkflowExecutionInfo{
		Status: st, Execution: &commonpb.WorkflowExecution{WorkflowId: id, RunId: "run-old"}, Memo: &commonpb.Memo{Fields: map[string]*commonpb.Payload{memoTenant: p}},
	}}, nil
}

func submitReq() *orchestratorv1.SubmitWorkItemRequest {
	return &orchestratorv1.SubmitWorkItemRequest{Scope: &commonv1.TenantScope{TenantId: "acme", ProjectId: "p1", Principal: "user:alice"}, WorkItemId: "WI-1", Title: "Reset password"}
}

func TestSubmitIsIdempotentWithDeterministicID(t *testing.T) {
	f := newFake()
	s := &Server{Temporal: f}
	ctx := context.Background()
	a, err := s.SubmitWorkItem(ctx, submitReq())
	require.NoError(t, err)
	require.Equal(t, "wi-acme-WI-1", a.GetWorkflowId())
	b, err := s.SubmitWorkItem(ctx, submitReq())
	require.NoError(t, err)
	require.Equal(t, a.GetRunId(), b.GetRunId())
	o := f.started["wi-acme-WI-1"]
	require.Equal(t, model.TaskQueue, o.TaskQueue)
	require.Equal(t, enumspb.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE, o.WorkflowIDReusePolicy)
	require.Equal(t, enumspb.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING, o.WorkflowIDConflictPolicy)

	f.closed["wi-acme-WI-2"] = true
	r := submitReq()
	r.WorkItemId = "WI-2"
	c, err := s.SubmitWorkItem(ctx, r)
	require.NoError(t, err)
	require.Equal(t, "run-old", c.GetRunId(), "closed workflow is not restarted")

	r.Title = " "
	_, err = s.SubmitWorkItem(ctx, r)
	require.Equal(t, codes.InvalidArgument, status.Code(err))
}

func TestSignalMappingAndGuards(t *testing.T) {
	f := newFake()
	s := &Server{Temporal: f}
	ctx := context.Background()
	ref, _ := s.SubmitWorkItem(ctx, submitReq())
	payload, _ := structpb.NewStruct(map[string]any{"approved": true})

	e, err := s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: ref, Name: model.SignalSpecApproved, Payload: payload, Actor: "user:po"})
	require.NoError(t, err)
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_UNSPECIFIED, e.GetCode())
	require.Equal(t, []string{model.SignalSpecApproved}, f.signals)
	require.Equal(t, true, f.payloads[0].Data["approved"])
	require.Equal(t, "user:po", f.payloads[0].Actor)

	e, _ = s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: ref, Name: model.SignalPlanApproved, Actor: "agent:planner"})
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, e.GetCode(), "agents never approve")
	e, _ = s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: ref, Name: "lease_expired", Actor: "user:x"})
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, e.GetCode(), "internal signals are not public")
	e, _ = s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: ref, Name: model.SignalCancel})
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, e.GetCode(), "actor required")
	e, _ = s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: &orchestratorv1.WorkflowRef{TenantId: "evil", WorkflowId: ref.GetWorkflowId()}, Name: model.SignalCancel, Actor: "user:x"})
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, e.GetCode(), "cross-tenant")
	// prefix collision: tenant "acme-WI" addressing wi-acme-WI-1 is caught by the memo check
	f.tenants["wi-acme-WI-1"] = "acme"
	e, _ = s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: &orchestratorv1.WorkflowRef{TenantId: "acme-WI", WorkflowId: "wi-acme-WI-1"}, Name: model.SignalCancel, Actor: "user:x"})
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, e.GetCode())
	e, _ = s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: &orchestratorv1.WorkflowRef{TenantId: "acme", WorkflowId: "wi-acme-nope"}, Name: model.SignalCancel, Actor: "user:x"})
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_NOT_FOUND, e.GetCode())
	e, _ = s.Signal(ctx, &orchestratorv1.SignalRequest{Ref: ref, Name: model.SignalCancel, Actor: "user:po"})
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_UNSPECIFIED, e.GetCode())
}

func TestDescribeUsesQuery(t *testing.T) {
	f := newFake()
	s := &Server{Temporal: f}
	ctx := context.Background()
	ref, _ := s.SubmitWorkItem(ctx, submitReq())
	f.state = model.DescribeState{Phase: model.PhaseAwaitSpecApproval, Status: model.StatusRunning, PendingSignals: []string{model.SignalSpecApproved, model.SignalCancel}, Tier: "T2"}
	st, err := s.Describe(ctx, ref)
	require.NoError(t, err)
	require.Equal(t, model.PhaseAwaitSpecApproval, st.GetPhase())
	require.Equal(t, model.StatusRunning, st.GetStatus())
	require.Equal(t, []string{"spec_approved", "cancel"}, st.GetPendingSignals())
	require.Equal(t, "T2", st.GetDetail().GetFields()["tier"].GetStringValue())

	_, err = s.Describe(ctx, &orchestratorv1.WorkflowRef{TenantId: "other", WorkflowId: ref.GetWorkflowId()})
	require.Equal(t, codes.PermissionDenied, status.Code(err))
	_, err = s.Describe(ctx, &orchestratorv1.WorkflowRef{TenantId: "acme", WorkflowId: "wi-acme-missing"})
	require.Equal(t, codes.NotFound, status.Code(err))
}

func TestSubmitReworkStartsANewRunOnlyAfterTheOldOneClosed(t *testing.T) {
	f := newFake()
	s := &Server{Temporal: f}
	ctx := context.Background()
	_, err := s.SubmitWorkItem(ctx, submitReq())
	require.NoError(t, err)

	r := submitReq()
	r.Rework = &orchestratorv1.ReworkRequest{Round: 1, FromStatus: "in_progress", Feedback: "add rate limiting", RequestedBy: "user:rm"}
	_, err = s.SubmitWorkItem(ctx, r)
	require.Equal(t, codes.FailedPrecondition, status.Code(err), "a running lifecycle is never replaced")

	f.closed["wi-acme-WI-1"] = true
	ref, err := s.SubmitWorkItem(ctx, r)
	require.NoError(t, err)
	require.Equal(t, "wi-acme-WI-1", ref.GetWorkflowId(), "same workflow id: release signals keep reaching the rework run")
	require.Equal(t, "run-rework", ref.GetRunId())
	o := f.started["wi-acme-WI-1"]
	require.Equal(t, enumspb.WORKFLOW_ID_CONFLICT_POLICY_FAIL, o.WorkflowIDConflictPolicy)
	in := f.lastInput.(model.WorkItemInput)
	require.Equal(t, &model.ReworkInput{Round: 1, FromStatus: "in_progress", Feedback: "add rate limiting", RequestedBy: "user:rm"}, in.Rework)

	for _, bad := range []*orchestratorv1.ReworkRequest{
		{Round: 0, FromStatus: "in_progress", Feedback: "x"},
		{Round: 1, FromStatus: "done", Feedback: "x"},
		{Round: 1, FromStatus: "rolled_back", Feedback: " "},
	} {
		r.Rework = bad
		_, err = s.SubmitWorkItem(ctx, r)
		require.Equal(t, codes.InvalidArgument, status.Code(err), "%+v", bad)
	}
}
