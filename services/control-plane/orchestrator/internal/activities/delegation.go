package activities

import (
	"context"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/encoding/protojson"
)

// DelegatedTasks registers a delegated child task on the platform: a task row of the work item in status `ready`
// (leasable by ClaimTask), linked to its parent task, WITHOUT touching the sealed plan (UpsertPlan refuses changes to
// a started plan). Idempotent by idempotency key. Backed by platform WorkService.AddDelegatedTask
// (PlatformDelegatedTasks); not wired ⇒ every delegation is refused with a clear reason.
type DelegatedTasks interface {
	AddDelegatedTask(ctx context.Context, in model.DelegatedTaskIn) (model.DelegatedTaskOut, error)
}

// DelegatedTaskRegistrar is the platform WorkService subset behind DelegatedTasks (the generated client satisfies it).
type DelegatedTaskRegistrar interface {
	AddDelegatedTask(ctx context.Context, in *platformv1.AddDelegatedTaskRequest, opts ...grpc.CallOption) (*platformv1.AddDelegatedTaskResponse, error)
}

// PlatformDelegatedTasks implements DelegatedTasks with platform WorkService.AddDelegatedTask.
type PlatformDelegatedTasks struct{ Work DelegatedTaskRegistrar }

// NewPlatformDelegatedTasks wires WorkService.AddDelegatedTask on the platform connection.
func NewPlatformDelegatedTasks(conn grpc.ClientConnInterface) *PlatformDelegatedTasks {
	return &PlatformDelegatedTasks{Work: platformv1.NewWorkServiceClient(conn)}
}

// AddDelegatedTask maps the activity input onto the platform RPC (idempotent by key on the platform side).
func (p *PlatformDelegatedTasks) AddDelegatedTask(ctx context.Context, in model.DelegatedTaskIn) (model.DelegatedTaskOut, error) {
	resp, err := p.Work.AddDelegatedTask(ctx, &platformv1.AddDelegatedTaskRequest{
		Scope:      &commonv1.TenantScope{TenantId: in.Scope.TenantID, ProjectId: in.Scope.ProjectID, Principal: "orchestrator"},
		WorkItemId: in.WorkItemID, ParentTaskId: in.ParentTaskID, DelegationId: in.DelegationID, Role: in.Role, Title: in.Title,
		OwnershipPaths: in.OwnershipPaths, SideEffectClass: domain.SideEffectProto(in.SideEffect), Depth: int32(in.Depth),
		Budget: &commonv1.Budget{Tokens: in.Budget.Tokens, Usd: in.Budget.USD, WallClockSec: in.Budget.WallClockSec, ToolCalls: in.Budget.ToolCalls,
			RepairLoops: in.Budget.RepairLoops},
		IdempotencyKey: in.IdempotencyKey, RequestedBy: in.RequestedBy,
	})
	if err != nil {
		return model.DelegatedTaskOut{}, err
	}
	return model.DelegatedTaskOut{TaskID: resp.GetTaskId()}, nil
}

// Sessions is the HarnessService subset that runs a delegated child (the generated client satisfies it).
type Sessions interface {
	StartTask(ctx context.Context, in *harnessv1.StartTaskRequest, opts ...grpc.CallOption) (*harnessv1.TaskSession, error)
	AwaitOutcome(ctx context.Context, in *harnessv1.SessionRef, opts ...grpc.CallOption) (*harnessv1.TaskOutcome, error)
	Cancel(ctx context.Context, in *harnessv1.CancelRequest, opts ...grpc.CallOption) (*harnessv1.Ack, error)
}

// NewHarnessSessions wires HarnessService for delegated children.
func NewHarnessSessions(conn grpc.ClientConnInterface) Sessions {
	return harnessv1.NewHarnessServiceClient(conn)
}

// ErrDelegationUnsupported: the platform or harness port for delegation is not wired.
const ErrDelegationUnsupported = "delegation is not available: the platform cannot register delegated tasks (WorkService.AddDelegatedTask) or the harness is not wired"

// AddDelegatedTask → platform DelegatedTasks port.
func (a *Activities) AddDelegatedTask(ctx context.Context, in model.DelegatedTaskIn) (model.DelegatedTaskOut, error) {
	if a.C.DelegatedTasks == nil || a.C.Sessions == nil {
		return model.DelegatedTaskOut{}, a.done("AddDelegatedTask", AppError("AddDelegatedTask", commonv1.ErrorCode_ERROR_CODE_PLATFORM_BLOCKED, ErrDelegationUnsupported, false, nil))
	}
	out, err := a.C.DelegatedTasks.AddDelegatedTask(ctx, in)
	if err != nil {
		return out, a.done("AddDelegatedTask", Classify("AddDelegatedTask", err))
	}
	return out, a.done("AddDelegatedTask", nil)
}

// ChildContract turns the harness's unsealed draft into the child's contract: the orchestrator sets identity, scope,
// ownership and the granted budget (the harness seals the contract hash at StartTask).
func ChildContract(in model.RunDelegatedIn) (*commonv1.TaskContract, error) {
	ct := &commonv1.TaskContract{}
	if in.ContractJSON != "" {
		if err := (protojson.UnmarshalOptions{DiscardUnknown: true}).Unmarshal([]byte(in.ContractJSON), ct); err != nil {
			return nil, err
		}
	}
	ct.TaskId, ct.WorkItemId, ct.ContractHash = in.TaskID, in.WorkItemID, ""
	ct.Scope = &commonv1.TenantScope{TenantId: in.Scope.TenantID, ProjectId: in.Scope.ProjectID, Principal: "orchestrator"}
	ct.OwnershipPaths = append([]string{}, in.OwnershipPaths...)
	if ct.Budget == nil {
		ct.Budget = &commonv1.Budget{}
	}
	ct.Budget.Tokens, ct.Budget.Usd = in.Budget.Tokens, in.Budget.USD
	if in.Budget.WallClockSec > 0 {
		ct.Budget.WallClockSec = in.Budget.WallClockSec
	}
	if in.Budget.ToolCalls > 0 {
		ct.Budget.ToolCalls = in.Budget.ToolCalls
	}
	return ct, nil
}

var outcomeNames = map[harnessv1.Outcome]string{
	harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION: "ready_for_verification", harnessv1.Outcome_OUTCOME_ESCALATED: "escalated",
	harnessv1.Outcome_OUTCOME_PAUSED: "paused", harnessv1.Outcome_OUTCOME_REFUSED: "refused", harnessv1.Outcome_OUTCOME_FAILED: "failed",
	harnessv1.Outcome_OUTCOME_CANCELLED: "cancelled",
}

// RunDelegatedTask starts the child harness session under the orchestrator-issued fencing token and waits for its
// outcome, renewing the lease (ClaimTask by the same holder) every third of its TTL and heartbeating. A lost lease
// cancels the session (outcome lease_lost); cancellation of the activity (delegation cancelled) cancels it too.
func (a *Activities) RunDelegatedTask(ctx context.Context, in model.RunDelegatedIn) (model.RunDelegatedOut, error) {
	if a.C.Sessions == nil {
		return model.RunDelegatedOut{}, a.done("RunDelegatedTask", AppError("RunDelegatedTask", commonv1.ErrorCode_ERROR_CODE_PLATFORM_BLOCKED, ErrDelegationUnsupported, false, nil))
	}
	ct, err := ChildContract(in)
	if err != nil {
		return model.RunDelegatedOut{}, a.done("RunDelegatedTask", AppError("RunDelegatedTask", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, "child contract: "+err.Error(), false, err))
	}
	sess, err := a.C.Sessions.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: in.IdempotencyKey, FencingToken: in.FencingToken, Contract: ct,
		AdapterHint: in.AdapterHint, SandboxProfile: in.SandboxProfile})
	if err != nil {
		return model.RunDelegatedOut{}, a.done("RunDelegatedTask", Classify("StartTask", err))
	}
	ref := &harnessv1.SessionRef{TenantId: in.Scope.TenantID, SessionId: sess.GetSessionId()}
	type res struct {
		o   *harnessv1.TaskOutcome
		err error
	}
	octx, stop := context.WithCancel(ctx)
	defer stop()
	ch := make(chan res, 1)
	go func() {
		o, err := a.C.Sessions.AwaitOutcome(octx, ref)
		ch <- res{o, err}
	}()
	cancelSession := func(cause string) {
		cctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = a.C.Sessions.Cancel(cctx, &harnessv1.CancelRequest{Session: ref, Cause: cause, Actor: "orchestrator"})
	}
	poll := in.PollInterval
	if poll <= 0 {
		poll = 5 * time.Second
	}
	ttl := time.Duration(in.TTLSec) * time.Second
	lastRenew := a.now()
	for {
		select {
		case r := <-ch:
			if r.err != nil {
				if ctx.Err() != nil {
					cancelSession("delegation cancelled")
					return model.RunDelegatedOut{SessionID: ref.SessionId}, ctx.Err()
				}
				return model.RunDelegatedOut{SessionID: ref.SessionId}, a.done("RunDelegatedTask", Classify("AwaitOutcome", r.err))
			}
			o := r.o
			name := outcomeNames[o.GetOutcome()]
			if name == "" {
				name = "failed"
			}
			return model.RunDelegatedOut{SessionID: ref.SessionId, Outcome: name, Reason: o.GetReason(), EvidenceIDs: o.GetEvidenceIds(), HeadCommit: o.GetHeadCommit(),
				OutputJSON: o.GetOutputJson()}, a.done("RunDelegatedTask", nil)
		case <-ctx.Done():
			cancelSession("delegation cancelled")
			return model.RunDelegatedOut{SessionID: ref.SessionId, Outcome: "cancelled"}, ctx.Err()
		case <-time.After(poll):
		}
		recordHeartbeat(ctx, ref.SessionId)
		if ttl > 0 && a.now().Sub(lastRenew) >= ttl/3 {
			l, err := a.ClaimTask(ctx, model.ClaimIn{TenantID: in.Scope.TenantID, TaskID: in.TaskID, Holder: in.Holder, TTLSec: in.TTLSec})
			if err != nil {
				continue // transient: retried at the next poll (the lease outlives a third of its TTL)
			}
			if !l.Granted || l.FencingToken != in.FencingToken {
				cancelSession("lease lost")
				return model.RunDelegatedOut{SessionID: ref.SessionId, Outcome: "lease_lost", Reason: "the child task's lease was lost"}, a.done("RunDelegatedTask", nil)
			}
			lastRenew = a.now()
		}
	}
}
