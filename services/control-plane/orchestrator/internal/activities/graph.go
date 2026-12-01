package activities

import (
	"context"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/activity"
)

// AwaitGraph polls AgentGraphService.GetGraphRun until the run leaves `running` (interrupted / completed / failed /
// cancelled), heartbeating to Temporal on every poll so a lost worker is detected within the heartbeat timeout.
//
// It is also the lease helper's heartbeat (docs/03 §5.1: heartbeat 30s, TTL 90s): while the graph runs, every lease
// the orchestrator granted is renewed (ClaimTask by the same holder) at start and then whenever a third of its TTL has elapsed. If a renewal
// is refused or comes back with a different fencing token, the lease was lost (expired / reclaimed): the activity
// returns immediately with `Lost` so the workflow moves the task to `recovering` and re-issues a NEW token.
func (a *Activities) AwaitGraph(ctx context.Context, in model.AwaitGraphIn) (model.AwaitGraphOut, error) {
	poll := in.PollInterval
	if poll <= 0 {
		poll = 5 * time.Second
	}
	// zero value → every lease is renewed on the first iteration (it may have aged while the workflow waited)
	lastRenew := map[string]time.Time{}
	renewed := map[string]model.Lease{}
	for {
		var lost []string
		for _, r := range in.Renew {
			ttl := time.Duration(r.TTLSec) * time.Second
			if ttl <= 0 || a.now().Sub(lastRenew[r.TaskID]) < ttl/3 {
				continue
			}
			l, err := a.ClaimTask(ctx, model.ClaimIn{TaskID: r.TaskID, Holder: r.Holder, TTLSec: r.TTLSec, TenantID: in.TenantID})
			if err != nil {
				return model.AwaitGraphOut{}, a.done("AwaitGraph", err)
			}
			if !l.Granted || l.FencingToken != r.FencingToken {
				lost = append(lost, r.TaskID)
				continue
			}
			lastRenew[r.TaskID] = a.now()
			renewed[r.TaskID] = l
		}
		out := model.AwaitGraphOut{Lost: lost}
		for _, r := range in.Renew { // input order → deterministic output
			if l, ok := renewed[r.TaskID]; ok {
				out.Renewed = append(out.Renewed, l)
			}
		}
		if len(lost) > 0 {
			return out, a.done("AwaitGraph", nil)
		}
		run, err := a.C.Graph.GetGraphRun(ctx, &aiv1.GraphRunRef{TenantId: in.TenantID, ThreadId: in.ThreadID})
		if err != nil {
			return model.AwaitGraphOut{}, a.done("AwaitGraph", Classify("AwaitGraph", err))
		}
		snap := snapshotFromPB(run)
		if snap.Status != model.GraphRunning {
			out.Snapshot = snap
			return out, a.done("AwaitGraph", nil)
		}
		recordHeartbeat(ctx, snap.Status)
		select {
		case <-ctx.Done():
			return model.AwaitGraphOut{}, ctx.Err()
		case <-time.After(poll):
		}
	}
}

// recordHeartbeat is a no-op outside an activity context (direct unit tests).
func recordHeartbeat(ctx context.Context, details ...any) {
	defer func() { _ = recover() }()
	activity.RecordHeartbeat(ctx, details...)
}
