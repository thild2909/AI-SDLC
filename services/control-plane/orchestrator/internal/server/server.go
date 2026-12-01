// Package server is the gRPC facade (msn.orchestrator.v1.OrchestratorService) over the Temporal workflows.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	orchestratorv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/orchestrator/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/api/workflowservice/v1"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/converter"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"
)

// TemporalAPI is the subset of client.Client the facade uses (client.Client satisfies it).
type TemporalAPI interface {
	ExecuteWorkflow(ctx context.Context, options client.StartWorkflowOptions, workflow any, args ...any) (client.WorkflowRun, error)
	SignalWorkflow(ctx context.Context, workflowID string, runID string, signalName string, arg any) error
	QueryWorkflow(ctx context.Context, workflowID string, runID string, queryType string, args ...any) (converter.EncodedValue, error)
	DescribeWorkflowExecution(ctx context.Context, workflowID string, runID string) (*workflowservice.DescribeWorkflowExecutionResponse, error)
}

// Observer receives facade events (metrics). Optional.
type Observer interface {
	Submitted(reused bool)
	Signalled(name string, ok bool)
}

// Server implements OrchestratorService.
type Server struct {
	orchestratorv1.UnimplementedOrchestratorServiceServer
	Temporal  TemporalAPI
	TaskQueue string
	// Defaults are the lifecycle options put in every new workflow input (timeouts, bounds).
	Defaults model.Options
	Observer Observer
}

const memoTenant = "tenant_id"

// SubmitWorkItem starts WorkItemLifecycle with id wi-<tenant>-<workItemId>. Idempotent: a running workflow with the
// same id is reused (conflict policy USE_EXISTING); a closed one is never restarted (reuse policy REJECT_DUPLICATE)
// and its last run is returned.
func (s *Server) SubmitWorkItem(ctx context.Context, req *orchestratorv1.SubmitWorkItemRequest) (*orchestratorv1.WorkflowRef, error) {
	sc := req.GetScope()
	if sc.GetTenantId() == "" || req.GetWorkItemId() == "" || strings.TrimSpace(req.GetTitle()) == "" {
		return nil, status.Error(codes.InvalidArgument, "scope.tenant_id, work_item_id and title are required")
	}
	id := model.WorkflowID(sc.GetTenantId(), req.GetWorkItemId())
	in := model.WorkItemInput{
		Scope:      model.Scope{TenantID: sc.GetTenantId(), ProjectID: sc.GetProjectId(), Principal: sc.GetPrincipal()},
		WorkItemID: req.GetWorkItemId(), Title: req.GetTitle(), Description: req.GetDescription(),
		RepoRef: req.GetRepoRef(), BaseCommit: req.GetBaseCommit(), TouchedPaths: req.GetTouchedPaths(), Options: s.Defaults,
	}
	opts := client.StartWorkflowOptions{
		ID: id, TaskQueue: s.taskQueue(),
		WorkflowIDReusePolicy:    enumspb.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE,
		WorkflowIDConflictPolicy: enumspb.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING,
		Memo:                     map[string]any{memoTenant: sc.GetTenantId(), "work_item_id": req.GetWorkItemId()},
	}
	run, err := s.Temporal.ExecuteWorkflow(ctx, opts, model.WorkItemLifecycleName, in)
	if err != nil {
		var started *serviceerror.WorkflowExecutionAlreadyStarted
		if !errors.As(err, &started) {
			return nil, toStatus(err)
		}
		d, derr := s.Temporal.DescribeWorkflowExecution(ctx, id, "")
		if derr != nil {
			return nil, toStatus(derr)
		}
		s.observeSubmit(true)
		return &orchestratorv1.WorkflowRef{TenantId: sc.GetTenantId(), WorkflowId: id, RunId: d.GetWorkflowExecutionInfo().GetExecution().GetRunId()}, nil
	}
	s.observeSubmit(false)
	return &orchestratorv1.WorkflowRef{TenantId: sc.GetTenantId(), WorkflowId: id, RunId: run.GetRunID()}, nil
}

// Signal maps a facade signal to the workflow signal. Business refusals come back in-band as msn.common.v1.Error.
func (s *Server) Signal(ctx context.Context, req *orchestratorv1.SignalRequest) (*commonv1.Error, error) {
	name := req.GetName()
	if !isPublicSignal(name) {
		s.observeSignal(name, false)
		return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, Message: fmt.Sprintf("unknown signal %q (allowed: %s)", name, strings.Join(model.PublicSignals, ", "))}, nil
	}
	if strings.TrimSpace(req.GetActor()) == "" {
		s.observeSignal(name, false)
		return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, Message: "actor is required"}, nil
	}
	if name != model.SignalCancel && isAgentActor(req.GetActor()) {
		s.observeSignal(name, false)
		return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, Message: "approvals and answers require a human actor", Hint: "agents never approve (docs/00 §4)"}, nil
	}
	if e := s.checkTenant(ctx, req.GetRef()); e != nil {
		s.observeSignal(name, false)
		return e, nil
	}
	p := model.SignalPayload{Actor: req.GetActor()}
	if req.GetPayload() != nil {
		p.Data = req.GetPayload().AsMap()
	}
	if err := s.Temporal.SignalWorkflow(ctx, req.GetRef().GetWorkflowId(), req.GetRef().GetRunId(), name, p); err != nil {
		s.observeSignal(name, false)
		return errorFrom(err), nil
	}
	s.observeSignal(name, true)
	return &commonv1.Error{}, nil
}

// Describe queries the workflow (`describe` query handler) for phase/status/pending signals.
func (s *Server) Describe(ctx context.Context, ref *orchestratorv1.WorkflowRef) (*orchestratorv1.WorkflowState, error) {
	if e := s.checkTenant(ctx, ref); e != nil {
		if e.GetCode() == commonv1.ErrorCode_ERROR_CODE_NOT_FOUND {
			return nil, status.Error(codes.NotFound, e.GetMessage())
		}
		return nil, status.Error(codes.PermissionDenied, e.GetMessage())
	}
	v, err := s.Temporal.QueryWorkflow(ctx, ref.GetWorkflowId(), ref.GetRunId(), model.QueryDescribe)
	if err != nil {
		return nil, toStatus(err)
	}
	var d model.DescribeState
	if err := v.Get(&d); err != nil {
		return nil, status.Errorf(codes.Internal, "decode describe: %v", err)
	}
	detail, err := toStruct(d)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "encode detail: %v", err)
	}
	return &orchestratorv1.WorkflowState{Ref: ref, Phase: d.Phase, Status: d.Status, Detail: detail, PendingSignals: d.PendingSignals}, nil
}

// checkTenant enforces tenant isolation: the workflow's memo tenant must equal ref.tenant_id.
func (s *Server) checkTenant(ctx context.Context, ref *orchestratorv1.WorkflowRef) *commonv1.Error {
	if ref.GetTenantId() == "" || ref.GetWorkflowId() == "" {
		return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, Message: "ref.tenant_id and ref.workflow_id are required"}
	}
	if !strings.HasPrefix(ref.GetWorkflowId(), "wi-"+ref.GetTenantId()+"-") {
		return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, Message: "workflow does not belong to the tenant"}
	}
	d, err := s.Temporal.DescribeWorkflowExecution(ctx, ref.GetWorkflowId(), ref.GetRunId())
	if err != nil {
		return errorFrom(err)
	}
	if f, ok := d.GetWorkflowExecutionInfo().GetMemo().GetFields()[memoTenant]; ok {
		var tenant string
		if err := converter.GetDefaultDataConverter().FromPayload(f, &tenant); err == nil && tenant != ref.GetTenantId() {
			return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, Message: "workflow does not belong to the tenant"}
		}
	}
	return nil
}

func (s *Server) taskQueue() string {
	if s.TaskQueue == "" {
		return model.TaskQueue
	}
	return s.TaskQueue
}

func (s *Server) observeSubmit(reused bool) {
	if s.Observer != nil {
		s.Observer.Submitted(reused)
	}
}

func (s *Server) observeSignal(name string, ok bool) {
	if s.Observer != nil {
		s.Observer.Signalled(name, ok)
	}
}

func isPublicSignal(n string) bool {
	for _, x := range model.PublicSignals {
		if x == n {
			return true
		}
	}
	return false
}

func isAgentActor(actor string) bool {
	a := strings.ToLower(strings.TrimSpace(actor))
	for _, p := range []string{"agent:", "harness:", "system:", "orchestrator:", "graph:"} {
		if strings.HasPrefix(a, p) {
			return true
		}
	}
	return false
}

func errorFrom(err error) *commonv1.Error {
	var nf *serviceerror.NotFound
	if errors.As(err, &nf) {
		return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_NOT_FOUND, Message: err.Error()}
	}
	return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_UPSTREAM_TRANSIENT, Message: err.Error(), Retryable: true}
}

func toStatus(err error) error {
	var nf *serviceerror.NotFound
	if errors.As(err, &nf) {
		return status.Error(codes.NotFound, err.Error())
	}
	var inv *serviceerror.InvalidArgument
	if errors.As(err, &inv) {
		return status.Error(codes.InvalidArgument, err.Error())
	}
	return status.Error(codes.Unavailable, err.Error())
}

func toStruct(v any) (*structpb.Struct, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	m := map[string]any{}
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, err
	}
	return structpb.NewStruct(m)
}
