package activities_test

import (
	"context"
	"errors"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/fakes"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/temporal"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func appErr(t *testing.T, err error) *temporal.ApplicationError {
	t.Helper()
	var ae *temporal.ApplicationError
	require.True(t, errors.As(err, &ae), "not an ApplicationError: %v", err)
	return ae
}

func TestClassifyGRPCCodes(t *testing.T) {
	cases := []struct {
		code      codes.Code
		typ       string
		retryable bool
	}{
		{codes.Unavailable, "ERROR_CODE_UPSTREAM_TRANSIENT", true},
		{codes.DeadlineExceeded, "ERROR_CODE_TIMEOUT", true},
		{codes.ResourceExhausted, "ERROR_CODE_RATE_LIMITED", true},
		{codes.Aborted, "ERROR_CODE_BUSY", true},
		{codes.Internal, "ERROR_CODE_INTERNAL", true},
		{codes.PermissionDenied, "ERROR_CODE_PERMISSION_DENIED", false},
		{codes.Unauthenticated, "ERROR_CODE_NEED_LOGIN", false},
		{codes.InvalidArgument, "ERROR_CODE_BAD_INPUT", false},
		{codes.NotFound, "ERROR_CODE_NOT_FOUND", false},
		{codes.FailedPrecondition, "ERROR_CODE_CONFLICT", false},
	}
	for _, c := range cases {
		ae := appErr(t, activities.Classify("op", status.Error(c.code, "x")))
		require.Equal(t, c.typ, ae.Type(), c.code.String())
		require.Equal(t, !c.retryable, ae.NonRetryable(), c.code.String())
	}
}

func TestClassifyDetailsWinAndDenialsNeverRetry(t *testing.T) {
	st, _ := status.New(codes.Unavailable, "x").WithDetails(&commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_POLICY_DENY, Retryable: true})
	ae := appErr(t, activities.Classify("op", st.Err()))
	require.Equal(t, "ERROR_CODE_POLICY_DENY", ae.Type())
	require.True(t, ae.NonRetryable(), "POLICY_DENY is never retried even when hinted retryable")

	st, _ = status.New(codes.Internal, "x").WithDetails(&commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_NOT_FOUND, Retryable: true})
	require.False(t, appErr(t, activities.Classify("op", st.Err())).NonRetryable(), "callee hint honoured outside the never-retry set")

	for _, c := range []commonv1.ErrorCode{commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, commonv1.ErrorCode_ERROR_CODE_POLICY_DENY, commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, commonv1.ErrorCode_ERROR_CODE_STALE_FENCING_TOKEN, commonv1.ErrorCode_ERROR_CODE_SANDBOX_NOT_ATTESTED} {
		require.False(t, activities.IsRetryable(c, true), c.String())
		require.Contains(t, activities.NonRetryableErrorTypes, c.String())
	}
	require.NotContains(t, activities.NonRetryableErrorTypes, "ERROR_CODE_UPSTREAM_TRANSIENT")
	require.NoError(t, activities.FromResult("op", &commonv1.Error{}))
	require.True(t, appErr(t, activities.FromResult("op", &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED})).NonRetryable())
	require.ErrorIs(t, activities.Classify("op", context.Canceled), context.Canceled)
	require.Equal(t, "ERROR_CODE_TIMEOUT", appErr(t, activities.Classify("op", context.DeadlineExceeded)).Type())
}

func newActs(t *testing.T, w *fakes.World) *activities.Activities {
	clients, stop := fakes.StartBufconn(w)
	t.Cleanup(stop)
	return activities.New(clients, nil)
}

func TestTransitionTaskRefusesCompletedWithoutGateHash(t *testing.T) {
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T1)
	a := newActs(t, w)
	err := a.TransitionTask(context.Background(), model.TaskTransitionIn{TenantID: "acme", TaskID: "task-1", To: "completed"})
	ae := appErr(t, err)
	require.Equal(t, "ERROR_CODE_POLICY_DENY", ae.Type())
	require.True(t, ae.NonRetryable())
	_, tasks, _, _ := w.Snapshot()
	require.Empty(t, tasks, "refused before any RPC")
}

func TestClaimRenewAndAwaitGraphDetectsLostLease(t *testing.T) {
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T1)
	a := newActs(t, w)
	ctx := context.Background()
	l1, err := a.ClaimTask(ctx, model.ClaimIn{TenantID: "acme", TaskID: "task-T-1", Holder: "graph:x", TTLSec: 90})
	require.NoError(t, err)
	require.True(t, l1.Granted)
	other, err := a.ClaimTask(ctx, model.ClaimIn{TenantID: "acme", TaskID: "task-T-1", Holder: "graph:y", TTLSec: 90})
	require.NoError(t, err)
	require.False(t, other.Granted, "live lease of another holder")
	again, err := a.ClaimTask(ctx, model.ClaimIn{TenantID: "acme", TaskID: "task-T-1", Holder: "graph:x", TTLSec: 90})
	require.NoError(t, err)
	require.Equal(t, l1.FencingToken, again.FencingToken, "same holder renews with the same token")

	w.ExpireLease("task-T-1")
	out, err := a.AwaitGraph(ctx, model.AwaitGraphIn{TenantID: "acme", ThreadID: "none", PollInterval: time.Millisecond,
		Renew: []model.LeaseRenewal{{TaskID: "task-T-1", Holder: "graph:x", FencingToken: l1.FencingToken, TTLSec: 0}}})
	// TTL 0 disables renewal: the graph lookup fails for an unknown thread
	require.Error(t, err)
	require.Empty(t, out.Lost)

	out, err = a.AwaitGraph(ctx, model.AwaitGraphIn{TenantID: "acme", ThreadID: "none", PollInterval: time.Millisecond,
		Renew: []model.LeaseRenewal{{TaskID: "task-T-1", Holder: "graph:x", FencingToken: l1.FencingToken, TTLSec: 90}}})
	require.NoError(t, err)
	require.Equal(t, []string{"task-T-1"}, out.Lost, "expired lease came back with a new token → lost")
}

func TestUpsertPlanMapsTaskIDs(t *testing.T) {
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T1)
	a := newActs(t, w)
	plan, err := a.PlanWork(context.Background(), model.PlanWorkIn{Scope: model.Scope{TenantID: "acme"}, WorkItemID: "WI-1", Tier: "T1"})
	require.NoError(t, err)
	require.Equal(t, "developer", plan.Tasks[0].Role)
	require.Equal(t, "SE2", string(plan.Tasks[0].SideEffect))
	require.NotNil(t, plan.Tasks[0].Budget, "budget carried to the graph")
	require.EqualValues(t, 400000, plan.Tasks[0].Budget.Tokens)
}

// ---- sweeper -----------------------------------------------------------------------------------------------

type fakeTemporal struct {
	refs     []activities.WorkflowRef
	leases   map[string][]model.LeaseView
	signals  []model.LeaseExpiredSignal
	queryErr error
}

func (f *fakeTemporal) ListRunningLifecycles(context.Context) ([]activities.WorkflowRef, error) {
	return f.refs, nil
}
func (f *fakeTemporal) QueryLeases(_ context.Context, r activities.WorkflowRef) ([]model.LeaseView, error) {
	return f.leases[r.ID], f.queryErr
}
func (f *fakeTemporal) SignalLeaseExpired(_ context.Context, _ activities.WorkflowRef, s model.LeaseExpiredSignal) error {
	f.signals = append(f.signals, s)
	return nil
}

func TestSweepLeasesSignalsOnlyDeadTokens(t *testing.T) {
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T1)
	clients, stop := fakes.StartBufconn(w)
	defer stop()
	a := activities.New(clients, nil)
	ctx := context.Background()
	live, _ := a.ClaimTask(ctx, model.ClaimIn{TenantID: "acme", TaskID: "task-A", Holder: "graph:t", TTLSec: 90})
	dead, _ := a.ClaimTask(ctx, model.ClaimIn{TenantID: "acme", TaskID: "task-B", Holder: "graph:t", TTLSec: 90})
	w.ExpireLease("task-B")
	past := time.Now().Add(-time.Minute).UTC().Format(time.RFC3339Nano)
	future := time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano)
	ft := &fakeTemporal{refs: []activities.WorkflowRef{{ID: "wi-acme-WI-1"}}, leases: map[string][]model.LeaseView{"wi-acme-WI-1": {
		{TenantID: "acme", TaskID: "A", PlatformID: "task-A", FencingToken: live.FencingToken, ExpiresAt: past}, // looks expired, platform says valid (renewed)
		{TenantID: "acme", TaskID: "B", PlatformID: "task-B", FencingToken: dead.FencingToken, ExpiresAt: past}, // dead
		{TenantID: "acme", TaskID: "C", PlatformID: "task-C", FencingToken: 99, ExpiresAt: future},              // not due: not even checked
	}}}
	sw := &activities.Sweeper{Temporal: ft, Work: clients.Work}
	out, err := sw.SweepLeases(ctx)
	require.NoError(t, err)
	require.Equal(t, model.SweepOut{Workflows: 1, Expired: 1}, out)
	require.Equal(t, []model.LeaseExpiredSignal{{TaskID: "B", FencingToken: dead.FencingToken}}, ft.signals)
}
