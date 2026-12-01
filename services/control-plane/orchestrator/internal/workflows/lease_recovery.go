package workflows

import (
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/workflow"
)

var sweeper *activities.Sweeper

// LeaseRecovery is a short cron workflow (started by the worker with CronSchedule, id "lease-recovery"): one sweep
// per run. It asks every running WorkItemLifecycle for its granted leases, validates the expired-looking ones against
// the platform (ValidateFencing is the authority) and signals `lease_expired` for dead tokens, so the owning workflow
// moves the task to `recovering` and re-issues a NEW fencing token (docs/03 §5.1 H10, §6.2).
func LeaseRecovery(ctx workflow.Context) (model.SweepOut, error) {
	ctx = workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout: 2 * time.Minute, HeartbeatTimeout: time.Minute, RetryPolicy: retry(3, 10*time.Second),
	})
	var out model.SweepOut
	err := workflow.ExecuteActivity(ctx, sweeper.SweepLeases).Get(ctx, &out)
	return out, err
}
