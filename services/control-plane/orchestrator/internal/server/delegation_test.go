package server

import (
	"context"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	orchestratorv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/orchestrator/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/converter"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// delegTemporal simulates the lifecycle's delegation decisions on top of the facade fake.
type delegTemporal struct {
	*fakeTemporal
	decide  func(model.DelegationRequest) model.DelegationState
	ds      []model.DelegationState
	signals []any
}

func (f *delegTemporal) SignalWorkflow(_ context.Context, id, _ string, name string, arg any) error {
	f.signals = append(f.signals, arg)
	switch r := arg.(type) {
	case model.DelegationRequest:
		if f.decide != nil {
			f.ds = append(f.ds, f.decide(r))
		}
	case model.DelegationCancel:
		for i := range f.ds {
			if f.ds[i].ID == r.DelegationID || (r.IdempotencyKey != "" && f.ds[i].IdempotencyKey == r.IdempotencyKey) {
				f.ds[i].Status = domain.DelegationCancelled
			}
		}
	}
	return nil
}

func (f *delegTemporal) QueryWorkflow(_ context.Context, _ string, _ string, q string, _ ...any) (converter.EncodedValue, error) {
	p, _ := converter.GetDefaultDataConverter().ToPayloads(f.ds)
	return encoded{p: p}, nil
}

func delegReq() *orchestratorv1.DelegateTaskRequest {
	return &orchestratorv1.DelegateTaskRequest{Scope: &commonv1.TenantScope{TenantId: "acme", ProjectId: "p1"}, WorkItemId: "WI-1", ParentTaskId: "task-T-1",
		ParentFencingToken: 7, IdempotencyKey: "k1", Role: "qa", Goal: "tests", OwnershipPaths: []string{"src/auth/tests/**"}, SideEffectClass: "se1",
		ChildContract: &commonv1.TaskContract{Goal: "tests", Budget: &commonv1.Budget{Tokens: 1000, Usd: 1}}, RequestedBy: "agent:developer:r1"}
}

func TestDelegateTaskSignalsAndReturnsDecision(t *testing.T) {
	f := &delegTemporal{fakeTemporal: newFake()}
	f.tenants["wi-acme-WI-1"] = "acme"
	var got model.DelegationRequest
	f.decide = func(r model.DelegationRequest) model.DelegationState {
		got = r
		return model.DelegationState{ID: "dg-1", IdempotencyKey: r.IdempotencyKey, ChildTaskID: "task-dg-1", Status: domain.DelegationAccepted, Depth: 1, Budget: domain.Budget{Tokens: 500}}
	}
	s := &Server{Temporal: f, DelegationPoll: time.Millisecond}
	resp, err := s.DelegateTask(context.Background(), delegReq())
	require.NoError(t, err)
	require.True(t, resp.GetAccepted())
	require.Equal(t, "task-dg-1", resp.GetChildTaskId())
	require.Equal(t, int64(500), resp.GetBudget().GetTokens())
	require.Equal(t, domain.SideEffect("SE1"), got.SideEffect)
	require.Equal(t, int64(1000), got.Budget.Tokens)
	require.Contains(t, got.ContractJSON, `"goal":"tests"`)

	d, err := s.GetDelegation(context.Background(), &orchestratorv1.DelegationRef{TenantId: "acme", WorkItemId: "WI-1", DelegationId: "dg-1"})
	require.NoError(t, err)
	require.Equal(t, domain.DelegationAccepted, d.GetStatus())

	c, err := s.CancelDelegation(context.Background(), &orchestratorv1.CancelDelegationRequest{Ref: &orchestratorv1.DelegationRef{TenantId: "acme", WorkItemId: "WI-1", DelegationId: "dg-1"}, Actor: "agent:developer:r1"})
	require.NoError(t, err)
	require.Equal(t, domain.DelegationCancelled, c.GetStatus())
}

func TestDelegateTaskTenantIsolationAndTimeout(t *testing.T) {
	f := &delegTemporal{fakeTemporal: newFake()}
	f.tenants["wi-acme-WI-1"] = "acme"
	s := &Server{Temporal: f, DelegationWait: 20 * time.Millisecond, DelegationPoll: time.Millisecond}
	r := delegReq()
	r.ChildContract.Scope = &commonv1.TenantScope{TenantId: "evil"}
	_, err := s.DelegateTask(context.Background(), r)
	require.Equal(t, codes.PermissionDenied, status.Code(err))

	r = delegReq()
	r.Scope.TenantId = "other"
	_, err = s.DelegateTask(context.Background(), r)
	require.Error(t, err, "another tenant's work item is never reachable")

	// no decision (old workflow version): refused, and the request is withdrawn
	resp, err := s.DelegateTask(context.Background(), delegReq())
	require.NoError(t, err)
	require.False(t, resp.GetAccepted())
	last, ok := f.signals[len(f.signals)-1].(model.DelegationCancel)
	require.True(t, ok)
	require.Equal(t, "k1", last.IdempotencyKey)
}
