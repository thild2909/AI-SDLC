package workflows

import (
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
)

// a is the nil receiver used to reference activity methods by name (Temporal resolves the registered name).
var a *activities.Activities

func retry(maxAttempts int32, maxInterval time.Duration) *temporal.RetryPolicy {
	return &temporal.RetryPolicy{
		InitialInterval:        time.Second,
		BackoffCoefficient:     2,
		MaximumInterval:        maxInterval,
		MaximumAttempts:        maxAttempts,
		NonRetryableErrorTypes: activities.NonRetryableErrorTypes,
	}
}

// platformCtx: quick, idempotent platform calls (work/evidence/inbox/events).
func platformCtx(ctx workflow.Context) workflow.Context {
	return workflow.WithActivityOptions(ctx, workflow.ActivityOptions{StartToCloseTimeout: 30 * time.Second, RetryPolicy: retry(10, time.Minute)})
}

// aiCtx: cognition calls (LLM-backed, slower; idempotent by request content).
func aiCtx(ctx workflow.Context) workflow.Context {
	return workflow.WithActivityOptions(ctx, workflow.ActivityOptions{StartToCloseTimeout: 12 * time.Minute, RetryPolicy: retry(5, 2*time.Minute)}) // DraftSpec self-revises (up to 3 drafts + replays on a frontier model)
}

// graphAwaitCtx: long-running poll with heartbeats; a lost worker is detected within HeartbeatTimeout.
func graphAwaitCtx(ctx workflow.Context, poll, runTimeout time.Duration) workflow.Context {
	return workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout: runTimeout, HeartbeatTimeout: 3*poll + 30*time.Second, RetryPolicy: retry(20, time.Minute),
	})
}

// bestEffortCtx: compensation, events and memory — never block the lifecycle on them.
func bestEffortCtx(ctx workflow.Context) workflow.Context {
	return workflow.WithActivityOptions(ctx, workflow.ActivityOptions{StartToCloseTimeout: 30 * time.Second, RetryPolicy: retry(3, 10*time.Second)})
}
