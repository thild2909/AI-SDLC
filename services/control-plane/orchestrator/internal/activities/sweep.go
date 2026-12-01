package activities

import (
	"context"
	"fmt"
	"time"

	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/api/enums/v1"
	"go.temporal.io/api/workflowservice/v1"
	"go.temporal.io/sdk/client"
)

// WorkflowRef identifies a running lifecycle workflow.
type WorkflowRef struct{ ID, RunID string }

// TemporalPort is what the lease sweeper needs from Temporal: list running lifecycle workflows, query their
// leases, and signal lease expiry.
type TemporalPort interface {
	ListRunningLifecycles(ctx context.Context) ([]WorkflowRef, error)
	QueryLeases(ctx context.Context, ref WorkflowRef) ([]model.LeaseView, error)
	SignalLeaseExpired(ctx context.Context, ref WorkflowRef, sig model.LeaseExpiredSignal) error
}

// Sweeper implements the LeaseRecovery activity.
type Sweeper struct {
	Temporal TemporalPort
	Work     Work
	Now      func() time.Time
	// Grace is added to a lease's recorded expiry before the platform is asked (clock skew).
	Grace time.Duration
}

// SweepLeases finds leases granted by lifecycle workflows that are past their recorded expiry, asks the platform
// (ValidateFencing — the authority) whether the token is still valid, and signals `lease_expired` to the owning
// workflow for every dead token. The workflow then moves the task to `recovering` and re-issues a NEW token on the
// next lease request (docs/03 §6.2 Running → Recovering → Leased).
func (s *Sweeper) SweepLeases(ctx context.Context) (model.SweepOut, error) {
	now := time.Now
	if s.Now != nil {
		now = s.Now
	}
	refs, err := s.Temporal.ListRunningLifecycles(ctx)
	if err != nil {
		return model.SweepOut{}, Classify("SweepLeases.List", err)
	}
	out := model.SweepOut{Workflows: len(refs)}
	for _, ref := range refs {
		leases, err := s.Temporal.QueryLeases(ctx, ref)
		if err != nil {
			continue // workflow closed meanwhile / query failed: next sweep
		}
		for _, l := range leases {
			exp, perr := time.Parse(time.RFC3339Nano, l.ExpiresAt)
			if perr == nil && now().Before(exp.Add(s.Grace)) {
				continue
			}
			v, err := s.Work.ValidateFencing(ctx, &platformv1.ValidateFencingRequest{TenantId: l.TenantID, TaskId: l.PlatformID, FencingToken: l.FencingToken})
			if err != nil {
				return out, Classify("SweepLeases.ValidateFencing", err)
			}
			if v.GetValid() {
				continue
			}
			if err := s.Temporal.SignalLeaseExpired(ctx, ref, model.LeaseExpiredSignal{TaskID: l.TaskID, FencingToken: l.FencingToken}); err != nil {
				continue
			}
			out.Expired++
		}
		recordHeartbeat(ctx, out)
	}
	return out, nil
}

// TemporalClientPort implements TemporalPort over a Temporal client.
type TemporalClientPort struct {
	Client    client.Client
	Namespace string
}

func (p TemporalClientPort) ListRunningLifecycles(ctx context.Context) ([]WorkflowRef, error) {
	var out []WorkflowRef
	var token []byte
	for {
		resp, err := p.Client.ListWorkflow(ctx, &workflowservice.ListWorkflowExecutionsRequest{
			Namespace: p.Namespace, PageSize: 200, NextPageToken: token,
			Query: fmt.Sprintf("WorkflowType = '%s' AND ExecutionStatus = 'Running'", model.WorkItemLifecycleName),
		})
		if err != nil {
			return nil, err
		}
		for _, e := range resp.GetExecutions() {
			if e.GetStatus() == enums.WORKFLOW_EXECUTION_STATUS_RUNNING {
				out = append(out, WorkflowRef{ID: e.GetExecution().GetWorkflowId(), RunID: e.GetExecution().GetRunId()})
			}
		}
		token = resp.GetNextPageToken()
		if len(token) == 0 {
			return out, nil
		}
	}
}

func (p TemporalClientPort) QueryLeases(ctx context.Context, ref WorkflowRef) ([]model.LeaseView, error) {
	v, err := p.Client.QueryWorkflow(ctx, ref.ID, ref.RunID, model.QueryLeases)
	if err != nil {
		return nil, err
	}
	var out []model.LeaseView
	return out, v.Get(&out)
}

func (p TemporalClientPort) SignalLeaseExpired(ctx context.Context, ref WorkflowRef, sig model.LeaseExpiredSignal) error {
	return p.Client.SignalWorkflow(ctx, ref.ID, ref.RunID, model.SignalLeaseExpired, sig)
}
