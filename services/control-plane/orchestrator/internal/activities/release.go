package activities

// Release activities (deployments module): gRPC client of the platform ReleaseService + deployment-target drivers.
// Rules (pre-checks, approvals required, rollback plan, evidence bindings) live in the platform; drivers and
// verification run here, on the worker. A failed deploy / verification is a RESULT (ok=false), never an activity
// error, so Temporal never re-runs a deployment blindly; the workflow decides (automatic rollback).

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/deploy"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/activity"
	"google.golang.org/protobuf/types/known/structpb"
)

func (a *Activities) drivers() *deploy.Registry {
	if a.Drivers == nil {
		a.Drivers = deploy.Default()
	}
	return a.Drivers
}

func (a *Activities) release(op string) (platformv1.ReleaseServiceClient, error) {
	if a.C.Release == nil {
		return nil, AppError(op, commonv1.ErrorCode_ERROR_CODE_UPSTREAM_BROKEN, "ReleaseService client not configured", false, nil)
	}
	return a.C.Release, nil
}

func refPB(r model.ReleaseRef) *platformv1.ReleaseRunRef {
	return &platformv1.ReleaseRunRef{TenantId: r.TenantID, ReleaseId: r.ReleaseID, DeploymentId: r.DeploymentID}
}

func artifactsFromPB(xs []*platformv1.ReleaseArtifact) []deploy.Artifact {
	out := make([]deploy.Artifact, 0, len(xs))
	for _, x := range xs {
		out = append(out, deploy.Artifact{Name: x.GetName(), Digest: x.GetDigest()})
	}
	return out
}

func rollbackPlanFromPB(p *platformv1.RollbackPlan) model.RollbackPlan {
	return model.RollbackPlan{Strategy: p.GetStrategy(), ToReleaseID: p.GetToReleaseId(), ToVersion: p.GetToVersion(), Artifacts: artifactsFromPB(p.GetArtifacts()), Steps: p.GetSteps(), PreviousDeploymentID: p.GetPreviousDeploymentId()}
}

func configJSON(s *structpb.Struct) string {
	if s == nil {
		return "{}"
	}
	b, err := json.Marshal(s.AsMap())
	if err != nil {
		return "{}"
	}
	return string(b)
}

// PrepareRelease → ReleaseService.PrepareRelease (pre-checks, target, rollback plan, approvals required).
func (a *Activities) PrepareRelease(ctx context.Context, in model.ReleaseRef) (model.ReleasePlan, error) {
	rs, err := a.release("PrepareRelease")
	if err != nil {
		return model.ReleasePlan{}, err
	}
	r, err := rs.PrepareRelease(ctx, refPB(in))
	if err != nil {
		return model.ReleasePlan{}, a.done("PrepareRelease", Classify("PrepareRelease", err))
	}
	out := model.ReleasePlan{
		ReleaseID: r.GetReleaseId(), Version: r.GetVersion(), ProjectID: r.GetProjectId(), DeploymentID: r.GetDeploymentId(),
		EnvironmentID: r.GetEnvironmentId(), EnvironmentName: r.GetEnvironmentName(), EnvironmentKind: r.GetEnvironmentKind(), Production: r.GetProduction(),
		MaxTier: r.GetMaxTier(), Driver: r.GetDriver(), TargetConfig: configJSON(r.GetTargetConfig()), Artifacts: artifactsFromPB(r.GetArtifacts()),
		Rollback: rollbackPlanFromPB(r.GetRollbackPlan()), RequiredApprovals: int(r.GetRequiredApprovals()), Ready: r.GetReady(), Blockers: r.GetBlockers(),
		FrozenUntil: r.GetFrozenUntil(), ReleaseStatus: r.GetReleaseStatus(), DeploymentStatus: r.GetDeploymentStatus(),
	}
	for _, w := range r.GetWorkItems() {
		out.WorkItems = append(out.WorkItems, model.ReleaseWorkItem{WorkItemID: w.GetWorkItemId(), Title: w.GetTitle(), Tier: w.GetTier(), Status: w.GetStatus(), GatesPassed: w.GetGatesPassed(), Reasons: w.GetReasons()})
	}
	if out.Ready {
		// the driver config is validated again here (defense in depth against a schema/driver mismatch)
		d, derr := a.drivers().Get(out.Driver)
		if derr == nil {
			derr = d.Validate(json.RawMessage(out.TargetConfig))
		}
		// tool-backed drivers: the binary / secret references must be present on this worker (not_configured blocks
		// the run cleanly before anything executes)
		if pf, ok := d.(deploy.Preflighter); derr == nil && ok {
			derr = pf.Preflight(ctx, json.RawMessage(out.TargetConfig))
		}
		if derr != nil {
			out.Ready, out.Blockers = false, append(out.Blockers, "target: "+derr.Error())
		}
	}
	return out, a.done("PrepareRelease", nil)
}

// TransitionRelease → ReleaseService.TransitionRelease (idempotent on the platform).
func (a *Activities) TransitionRelease(ctx context.Context, in model.ReleaseTransitionIn) error {
	rs, err := a.release("TransitionRelease")
	if err != nil {
		return err
	}
	req := &platformv1.ReleaseTransition{TenantId: in.Ref.TenantID, ReleaseId: in.Ref.ReleaseID, DeploymentId: in.Ref.DeploymentID, To: in.To, Reason: in.Reason, Actor: in.Actor}
	if in.Actor == "" {
		req.Actor = model.ReleaseActor
	}
	if len(in.Detail) > 0 {
		if req.Detail, err = toStruct(in.Detail); err != nil {
			return a.done("TransitionRelease", AppError("TransitionRelease", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, err.Error(), false, err))
		}
	}
	e, err := rs.TransitionRelease(ctx, req)
	if err != nil {
		return a.done("TransitionRelease", Classify("TransitionRelease", err))
	}
	return a.done("TransitionRelease", FromResult("TransitionRelease", e))
}

// RequestReleaseApproval → ReleaseService.RequestReleaseApproval (Inbox approval with the risk summary).
func (a *Activities) RequestReleaseApproval(ctx context.Context, in model.ReleaseRef) (model.ReleaseApprovalOut, error) {
	rs, err := a.release("RequestReleaseApproval")
	if err != nil {
		return model.ReleaseApprovalOut{}, err
	}
	r, err := rs.RequestReleaseApproval(ctx, refPB(in))
	if err != nil {
		return model.ReleaseApprovalOut{}, a.done("RequestReleaseApproval", Classify("RequestReleaseApproval", err))
	}
	return model.ReleaseApprovalOut{InboxItemID: r.GetInboxItemId(), ApprovalID: r.GetApprovalId(), RequiredApprovals: int(r.GetRequiredApprovals()), AutoApproved: r.GetAutoApproved(), PackageHash: r.GetPackageHash()}, a.done("RequestReleaseApproval", nil)
}

// GetReleaseApproval → ReleaseService.GetReleaseApproval (decision + distinct approvers).
func (a *Activities) GetReleaseApproval(ctx context.Context, in model.ApprovalStatusIn) (model.ApprovalStatusOut, error) {
	rs, err := a.release("GetReleaseApproval")
	if err != nil {
		return model.ApprovalStatusOut{}, err
	}
	r, err := rs.GetReleaseApproval(ctx, &platformv1.ReleaseApprovalQuery{TenantId: in.TenantID, ApprovalId: in.ApprovalID})
	if err != nil {
		return model.ApprovalStatusOut{}, a.done("GetReleaseApproval", Classify("GetReleaseApproval", err))
	}
	return model.ApprovalStatusOut{Decision: r.GetDecision(), Approvers: r.GetApprovers(), RequiredApprovals: int(r.GetRequiredApprovals()), Rationale: r.GetRationale()}, a.done("GetReleaseApproval", nil)
}

// logShipper batches driver output to ReleaseService.AppendDeploymentLogs. Sequence numbers start at
// attempt*1_000_000 so a retried activity never collides with lines already stored (idempotent on seq).
type logShipper struct {
	mu      sync.Mutex
	rs      platformv1.ReleaseServiceClient
	tenant  string
	dep     string
	seq     int64
	buf     []*platformv1.DeploymentLogLine
	total   int
	lastErr error
}

func (l *logShipper) add(stream, line string) {
	l.mu.Lock()
	l.seq++
	l.total++
	if len(line) > 4000 {
		line = line[:4000] + "…"
	}
	l.buf = append(l.buf, &platformv1.DeploymentLogLine{Seq: l.seq, At: time.Now().UTC().Format(time.RFC3339Nano), Stream: stream, Line: line})
	full := len(l.buf) >= 50
	l.mu.Unlock()
	if full {
		l.flush(context.Background())
	}
}

func (l *logShipper) flush(ctx context.Context) {
	l.mu.Lock()
	batch := l.buf
	l.buf = nil
	l.mu.Unlock()
	if len(batch) == 0 {
		return
	}
	cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	e, err := l.rs.AppendDeploymentLogs(cctx, &platformv1.DeploymentLogs{TenantId: l.tenant, DeploymentId: l.dep, Lines: batch})
	if err == nil {
		err = FromResult("AppendDeploymentLogs", e)
	}
	if err != nil {
		l.mu.Lock()
		l.lastErr = err
		l.mu.Unlock()
	}
}

func (a *Activities) shipper(ctx context.Context, rs platformv1.ReleaseServiceClient, tenant, dep string) *logShipper {
	attempt := int64(1)
	if activity.IsActivity(ctx) {
		attempt = int64(activity.GetInfo(ctx).Attempt)
	}
	return &logShipper{rs: rs, tenant: tenant, dep: dep, seq: (attempt - 1) * 1_000_000}
}

// heartbeatLoop heartbeats every 5 s while fn runs (driver runs can take minutes).
func heartbeatLoop(ctx context.Context, details func() any) func() {
	if !activity.IsActivity(ctx) {
		return func() {}
	}
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(5 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-t.C:
				activity.RecordHeartbeat(ctx, details())
			}
		}
	}()
	return func() { close(done) }
}

// RunDeployment runs the driver (deploy | rollback | undeploy). Driver failure ⇒ {ok:false, error}.
func (a *Activities) RunDeployment(ctx context.Context, in model.RunDeploymentIn) (model.RunDeploymentOut, error) {
	rs, err := a.release("RunDeployment")
	if err != nil {
		return model.RunDeploymentOut{}, err
	}
	logs := a.shipper(ctx, rs, in.TenantID, in.DeploymentID)
	d, err := a.drivers().Get(in.Driver)
	if err != nil {
		logs.add("system", err.Error())
		logs.flush(ctx)
		return model.RunDeploymentOut{Error: err.Error(), LogLines: logs.total}, a.done("RunDeployment", nil)
	}
	stop := heartbeatLoop(ctx, func() any { return map[string]any{"lines": logs.total} })
	logs.add("system", fmt.Sprintf("driver %s: %s %s to %s", d.Name(), in.Mode, in.Version, in.Environment))
	runErr := d.Run(ctx, deploy.Request{Mode: in.Mode, ReleaseID: in.ReleaseID, Version: in.Version, Environment: in.Environment, DeploymentID: in.DeploymentID, Artifacts: in.Artifacts, RollbackToVersion: in.RollbackToVersion, Config: json.RawMessage(in.Config)}, logs.add)
	stop()
	out := model.RunDeploymentOut{OK: runErr == nil}
	if runErr != nil {
		out.Error = runErr.Error()
		logs.add("system", "FAILED: "+runErr.Error())
	}
	logs.flush(ctx)
	out.LogLines = logs.total
	if ctx.Err() != nil {
		return out, ctx.Err()
	}
	return out, a.done("RunDeployment", nil)
}

func (a *Activities) verifier(ctx context.Context) deploy.Verifier {
	v := deploy.Verifier{Sleep: a.Sleep}
	if activity.IsActivity(ctx) {
		v.Heartbeat = func(d any) { activity.RecordHeartbeat(ctx, d) }
	}
	return v
}

// VerifyDeployment: health → smoke → canary window → telemetry, on the deployed target. Observations only; the
// workflow records each kind as evidence (RecordProductionEvidence).
func (a *Activities) VerifyDeployment(ctx context.Context, in model.VerifyIn) (model.VerifyOut, error) {
	d, err := a.drivers().Get(in.Driver)
	if err != nil {
		return model.VerifyOut{Failure: err.Error()}, a.done("VerifyDeployment", nil)
	}
	rep, err := a.verifier(ctx).Verify(ctx, d, json.RawMessage(in.Config))
	if err != nil {
		if ctx.Err() != nil {
			return model.VerifyOut{}, ctx.Err()
		}
		return model.VerifyOut{Failure: err.Error()}, a.done("VerifyDeployment", nil)
	}
	out := model.VerifyOut{Healthy: rep.Healthy, Passed: rep.Passed(), Kinds: rep.Kinds}
	if !out.Passed {
		out.Failure = rep.FailureSummary()
		if out.Failure == "" {
			out.Failure = "verification did not run"
		}
	}
	if rs, rerr := a.release("VerifyDeployment"); rerr == nil {
		l := a.shipper(ctx, rs, in.TenantID, in.DeploymentID)
		l.seq += 900_000 // verification lines after the deploy lines
		for _, k := range rep.Kinds {
			l.add("system", fmt.Sprintf("verify %s: passed=%v %s", k.Kind, k.Passed && !k.NotRun, k.Summary))
		}
		l.flush(ctx)
	}
	return out, a.done("VerifyDeployment", nil)
}

// RecordProductionEvidence → ReleaseService.RecordProductionEvidence (one kind; never for not-run kinds).
func (a *Activities) RecordProductionEvidence(ctx context.Context, in model.RecordEvidenceIn) (model.RecordEvidenceOut, error) {
	rs, err := a.release("RecordProductionEvidence")
	if err != nil {
		return model.RecordEvidenceOut{}, err
	}
	if in.Result.NotRun {
		return model.RecordEvidenceOut{}, a.done("RecordProductionEvidence", AppError("RecordProductionEvidence", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, "not-run verification is never recorded as evidence", false, nil))
	}
	obs, err := toStruct(in.Result.Observations)
	if err != nil {
		return model.RecordEvidenceOut{}, a.done("RecordProductionEvidence", AppError("RecordProductionEvidence", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, err.Error(), false, err))
	}
	r, err := rs.RecordProductionEvidence(ctx, &platformv1.ProductionEvidenceRequest{
		TenantId: in.TenantID, DeploymentId: in.DeploymentID, Kind: in.Result.Kind, Passed: in.Result.Passed,
		Examined: int32(in.Result.Examined), Total: int32(in.Result.Total), Observations: obs, Summary: in.Result.Summary,
	})
	if err != nil {
		return model.RecordEvidenceOut{}, a.done("RecordProductionEvidence", Classify("RecordProductionEvidence", err))
	}
	return model.RecordEvidenceOut{EvidenceID: r.GetEvidenceId(), Method: r.GetMethod(), WorkItemIDs: r.GetWorkItemIds()}, a.done("RecordProductionEvidence", nil)
}

// StartRollback → ReleaseService.StartRollback (rollback record + rollback deployment, with the recorded plan).
func (a *Activities) StartRollback(ctx context.Context, in model.StartRollbackIn) (model.RollbackRunOut, error) {
	rs, err := a.release("StartRollback")
	if err != nil {
		return model.RollbackRunOut{}, err
	}
	r, err := rs.StartRollback(ctx, &platformv1.StartRollbackRequest{TenantId: in.Ref.TenantID, ReleaseId: in.Ref.ReleaseID, DeploymentId: in.Ref.DeploymentID, Trigger: in.Trigger, Reason: in.Reason, RequestedBy: in.RequestedBy})
	if err != nil {
		return model.RollbackRunOut{}, a.done("StartRollback", Classify("StartRollback", err))
	}
	return model.RollbackRunOut{RollbackID: r.GetRollbackId(), RollbackDeploymentID: r.GetRollbackDeploymentId(), Plan: rollbackPlanFromPB(r.GetPlan()), Driver: r.GetDriver(), Config: configJSON(r.GetTargetConfig()), EnvironmentID: r.GetEnvironmentId()}, a.done("StartRollback", nil)
}

// RunRollback executes the recorded plan with the driver (redeploy_previous → rollback mode with the previous
// version and artifacts; undeploy → undeploy mode), then waits for the target to be healthy again.
func (a *Activities) RunRollback(ctx context.Context, in model.RunRollbackIn) (model.RunDeploymentOut, error) {
	run := in.Run
	mode := deploy.ModeRollback
	switch run.Plan.Strategy {
	case "redeploy_previous":
	case "undeploy":
		mode = deploy.ModeUndeploy
	default:
		return model.RunDeploymentOut{Error: fmt.Sprintf("rollback strategy %q is not executable", run.Plan.Strategy)}, a.done("RunRollback", nil)
	}
	out, err := a.RunDeployment(ctx, model.RunDeploymentIn{
		TenantID: in.TenantID, ReleaseID: in.ReleaseID, DeploymentID: run.RollbackDeploymentID, Environment: in.Environment, Driver: run.Driver, Config: run.Config,
		Mode: mode, Version: run.Plan.ToVersion, Artifacts: run.Plan.Artifacts, RollbackToVersion: run.Plan.ToVersion,
	})
	if err != nil || !out.OK || mode == deploy.ModeUndeploy {
		return out, err
	}
	d, derr := a.drivers().Get(run.Driver)
	if derr != nil {
		return model.RunDeploymentOut{Error: derr.Error(), LogLines: out.LogLines}, nil
	}
	ok, probes, herr := a.verifier(ctx).WaitHealthy(ctx, d, json.RawMessage(run.Config), deploy.KindRollbackHealth)
	if herr != nil {
		return model.RunDeploymentOut{Error: herr.Error(), LogLines: out.LogLines}, nil
	}
	if !ok {
		return model.RunDeploymentOut{Error: fmt.Sprintf("target not healthy after rollback (%d probes)", len(probes)), LogLines: out.LogLines}, nil
	}
	return out, nil
}

// FinishRollback → ReleaseService.FinishRollback.
func (a *Activities) FinishRollback(ctx context.Context, in model.FinishRollbackIn) error {
	rs, err := a.release("FinishRollback")
	if err != nil {
		return err
	}
	e, err := rs.FinishRollback(ctx, &platformv1.FinishRollbackRequest{TenantId: in.TenantID, RollbackId: in.RollbackID, Succeeded: in.Succeeded, Error: in.Error})
	if err != nil {
		return a.done("FinishRollback", Classify("FinishRollback", err))
	}
	return a.done("FinishRollback", FromResult("FinishRollback", e))
}

// FinalizeWorkItems → ReleaseService.FinalizeWorkItems (releasing → done for items whose lifecycle is gone).
func (a *Activities) FinalizeWorkItems(ctx context.Context, in model.FinalizeIn) ([]model.Finalization, error) {
	rs, err := a.release("FinalizeWorkItems")
	if err != nil {
		return nil, err
	}
	r, err := rs.FinalizeWorkItems(ctx, &platformv1.FinalizeWorkItemsRequest{TenantId: in.TenantID, DeploymentId: in.DeploymentID, WorkItemIds: in.WorkItemIDs})
	if err != nil {
		return nil, a.done("FinalizeWorkItems", Classify("FinalizeWorkItems", err))
	}
	var out []model.Finalization
	for _, x := range r.GetItems() {
		out = append(out, model.Finalization{WorkItemID: x.GetWorkItemId(), Status: x.GetStatus(), Reason: x.GetReason()})
	}
	return out, a.done("FinalizeWorkItems", nil)
}
