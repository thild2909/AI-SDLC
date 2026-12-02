package server

import (
	"context"
	"strings"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	orchestratorv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/orchestrator/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
)

// Agent self-delegation facade (wil-delegation). The harness of a running agent calls DelegateTask; the request is
// signalled to the work item's lifecycle (workflow id derived from tenant + work item ⇒ tenant isolation), which
// decides deterministically; the facade waits (bounded) for the decision through the `delegations` query.
// GetDelegation / CancelDelegation read / cancel by delegation id.

func (s *Server) delegationWait() (wait, poll time.Duration) {
	wait, poll = s.DelegationWait, s.DelegationPoll
	if wait <= 0 {
		wait = 20 * time.Second
	}
	if poll <= 0 {
		poll = 200 * time.Millisecond
	}
	return wait, poll
}

func (s *Server) delegations(ctx context.Context, wfID string) ([]model.DelegationState, error) {
	v, err := s.Temporal.QueryWorkflow(ctx, wfID, "", model.QueryDelegations)
	if err != nil {
		return nil, err
	}
	var out []model.DelegationState
	if err := v.Get(&out); err != nil {
		return nil, status.Errorf(codes.Internal, "decode delegations: %v", err)
	}
	return out, nil
}

func (s *Server) delegationRef(ctx context.Context, tenant, workItem string) (string, error) {
	if tenant == "" || workItem == "" {
		return "", status.Error(codes.InvalidArgument, "tenant_id and work_item_id are required")
	}
	id := model.WorkflowID(tenant, workItem)
	if e := s.checkTenant(ctx, &orchestratorv1.WorkflowRef{TenantId: tenant, WorkflowId: id}); e != nil {
		if e.GetCode() == commonv1.ErrorCode_ERROR_CODE_NOT_FOUND {
			return "", status.Error(codes.NotFound, e.GetMessage())
		}
		return "", status.Error(codes.PermissionDenied, e.GetMessage())
	}
	return id, nil
}

func delegationPB(d model.DelegationState) *orchestratorv1.Delegation {
	return &orchestratorv1.Delegation{DelegationId: d.ID, ParentTaskId: d.ParentTaskID, ChildTaskId: d.ChildTaskID, Status: d.Status, Role: d.Role,
		Summary: d.Summary, EvidenceIds: d.EvidenceIDs, HeadCommit: d.HeadCommit, OutputJson: d.OutputJSON, Reason: d.Reason, Depth: int32(d.Depth), SessionId: d.SessionID}
}

// DelegateTask submits a sub-task request of a running agent and returns the lifecycle's decision.
func (s *Server) DelegateTask(ctx context.Context, req *orchestratorv1.DelegateTaskRequest) (*orchestratorv1.DelegateTaskResponse, error) {
	sc := req.GetScope()
	if strings.TrimSpace(req.GetParentTaskId()) == "" || strings.TrimSpace(req.GetIdempotencyKey()) == "" || strings.TrimSpace(req.GetRole()) == "" || strings.TrimSpace(req.GetGoal()) == "" {
		return nil, status.Error(codes.InvalidArgument, "parent_task_id, idempotency_key, role and goal are required")
	}
	if cc := req.GetChildContract(); cc != nil && cc.GetScope() != nil && cc.GetScope().GetTenantId() != "" && cc.GetScope().GetTenantId() != sc.GetTenantId() {
		return nil, status.Error(codes.PermissionDenied, "child contract tenant differs from the request scope")
	}
	wfID, err := s.delegationRef(ctx, sc.GetTenantId(), req.GetWorkItemId())
	if err != nil {
		return nil, err
	}
	r := model.DelegationRequest{TenantID: sc.GetTenantId(), WorkItemID: req.GetWorkItemId(), ParentTaskID: req.GetParentTaskId(), ParentFencingToken: req.GetParentFencingToken(),
		IdempotencyKey: req.GetIdempotencyKey(), Role: req.GetRole(), Goal: req.GetGoal(), OwnershipPaths: req.GetOwnershipPaths(),
		SideEffect: domain.SideEffect(strings.ToUpper(req.GetSideEffectClass())), RequestedBy: req.GetRequestedBy(), Reason: req.GetReason()}
	if cc := req.GetChildContract(); cc != nil {
		b, err := protojson.Marshal(cc)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "child_contract: %v", err)
		}
		r.ContractJSON = string(b)
		if bd := cc.GetBudget(); bd != nil {
			r.Budget = domain.Budget{Tokens: bd.GetTokens(), USD: bd.GetUsd(), WallClockSec: bd.GetWallClockSec(), ToolCalls: bd.GetToolCalls()}
		}
	}
	if err := s.Temporal.SignalWorkflow(ctx, wfID, "", model.SignalDelegateTask, r); err != nil {
		return nil, toStatus(err)
	}
	s.observeSignal(model.SignalDelegateTask, true)
	wait, poll := s.delegationWait()
	deadline := time.Now().Add(wait)
	for {
		ds, err := s.delegations(ctx, wfID)
		if err == nil {
			for _, d := range ds {
				if d.IdempotencyKey != r.IdempotencyKey || d.Status == "" {
					continue
				}
				resp := &orchestratorv1.DelegateTaskResponse{Accepted: d.Status != domain.DelegationRejected, DelegationId: d.ID, ChildTaskId: d.ChildTaskID,
					Reason: d.Reason, Depth: int32(d.Depth)}
				if resp.Accepted {
					resp.Budget = &commonv1.Budget{Tokens: d.Budget.Tokens, Usd: d.Budget.USD, WallClockSec: d.Budget.WallClockSec, ToolCalls: d.Budget.ToolCalls}
				}
				return resp, nil
			}
		}
		if time.Now().After(deadline) {
			// undecided (old workflow version without delegation, or busy): withdraw so it can not start later
			_ = s.Temporal.SignalWorkflow(context.WithoutCancel(ctx), wfID, "", model.SignalCancelDelegation,
				model.DelegationCancel{IdempotencyKey: r.IdempotencyKey, Actor: "orchestrator", Reason: "no decision in time"})
			return &orchestratorv1.DelegateTaskResponse{Accepted: false, Reason: "the work item lifecycle did not decide the delegation in time (delegation unsupported by this run, or busy)"}, nil
		}
		select {
		case <-ctx.Done():
			return nil, status.FromContextError(ctx.Err()).Err()
		case <-time.After(poll):
		}
	}
}

// GetDelegation returns one delegation of the work item.
func (s *Server) GetDelegation(ctx context.Context, ref *orchestratorv1.DelegationRef) (*orchestratorv1.Delegation, error) {
	wfID, err := s.delegationRef(ctx, ref.GetTenantId(), ref.GetWorkItemId())
	if err != nil {
		return nil, err
	}
	ds, err := s.delegations(ctx, wfID)
	if err != nil {
		return nil, toStatus(err)
	}
	for _, d := range ds {
		if d.ID == ref.GetDelegationId() {
			return delegationPB(d), nil
		}
	}
	return nil, status.Errorf(codes.NotFound, "delegation %s not found", ref.GetDelegationId())
}

// CancelDelegation cancels an open delegation (its child session and lease) and returns its state.
func (s *Server) CancelDelegation(ctx context.Context, req *orchestratorv1.CancelDelegationRequest) (*orchestratorv1.Delegation, error) {
	ref := req.GetRef()
	if strings.TrimSpace(req.GetActor()) == "" {
		return nil, status.Error(codes.InvalidArgument, "actor is required")
	}
	if _, err := s.GetDelegation(ctx, ref); err != nil {
		return nil, err
	}
	wfID := model.WorkflowID(ref.GetTenantId(), ref.GetWorkItemId())
	if err := s.Temporal.SignalWorkflow(ctx, wfID, "", model.SignalCancelDelegation, model.DelegationCancel{DelegationID: ref.GetDelegationId(), Actor: req.GetActor(), Reason: req.GetReason()}); err != nil {
		return nil, toStatus(err)
	}
	s.observeSignal(model.SignalCancelDelegation, true)
	wait, poll := s.delegationWait()
	deadline := time.Now().Add(wait)
	for {
		d, err := s.GetDelegation(ctx, ref)
		if err != nil || !domain.DelegationOpen(d.GetStatus()) || time.Now().After(deadline) {
			return d, err
		}
		select {
		case <-ctx.Done():
			return d, nil
		case <-time.After(poll):
		}
	}
}
