package workflows

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/deploy"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
)

// ReleaseWorkflow is the durable release of one deployment run (docs/03 §3.3 L3/L4, §9 G5/G6; deployments module):
//
//	PrepareRelease (pre-checks: every work item passed its gates, promotion order, tier limits; frozen → durable timer)
//	→ approval via the Inbox (risk summary; T3+ or production ⇒ 2 distinct approvers; or approved by rule)
//	→ deploy via the driver → verify (smoke, canary window, telemetry ⇒ typed production evidence bound to the work items)
//	→ released (+ `release_verified` to the WorkItemLifecycle of every included item still `releasing`)
//	deploy/verification failure ⇒ automatic rollback to the previous release (recorded plan); `rollback` signal ⇒ manual.
//
// Workflow code decides nothing about rules: the platform evaluates them; drivers run in activities.
func ReleaseWorkflow(ctx workflow.Context, in model.ReleaseInput) (model.ReleaseResult, error) {
	r := &releaseRun{in: in, opt: in.Options.WithDefaults(), phase: model.RelPhasePrepare, status: model.RelPendingApproval,
		ref: model.ReleaseRef{TenantID: in.Scope.TenantID, ReleaseID: in.ReleaseID, DeploymentID: in.DeploymentID}}
	if err := workflow.SetQueryHandler(ctx, model.QueryDescribe, func() (model.ReleaseDescribe, error) { return r.describe(), nil }); err != nil {
		return r.result(), err
	}
	if in.Scope.TenantID == "" || in.ReleaseID == "" || in.DeploymentID == "" {
		r.status, r.reason = model.RelFailed, "tenant_id, release_id and deployment_id are required"
		return r.result(), temporal.NewNonRetryableApplicationError(r.reason, "ERROR_CODE_BAD_INPUT", nil)
	}
	r.listen(ctx)
	r.run(ctx)
	return r.result(), nil
}

// RollbackWorkflow is a manual rollback requested after the ReleaseWorkflow of the deployment finished.
func RollbackWorkflow(ctx workflow.Context, in model.RollbackInput) (model.ReleaseResult, error) {
	r := &releaseRun{in: model.ReleaseInput{Scope: in.Scope, ReleaseID: in.ReleaseID, DeploymentID: in.DeploymentID, Options: in.Options}, opt: in.Options.WithDefaults(),
		phase: model.RelPhaseRollback, status: model.RelReleased, ref: model.ReleaseRef{TenantID: in.Scope.TenantID, ReleaseID: in.ReleaseID, DeploymentID: in.DeploymentID}}
	if err := workflow.SetQueryHandler(ctx, model.QueryDescribe, func() (model.ReleaseDescribe, error) { return r.describe(), nil }); err != nil {
		return r.result(), err
	}
	if in.Scope.TenantID == "" || in.ReleaseID == "" || in.DeploymentID == "" {
		r.status, r.reason = model.RelFailed, "tenant_id, release_id and deployment_id are required"
		return r.result(), temporal.NewNonRetryableApplicationError(r.reason, "ERROR_CODE_BAD_INPUT", nil)
	}
	reason := in.Reason
	if reason == "" {
		reason = "manual rollback"
	}
	r.rollback(ctx, "manual", reason, in.Actor, "")
	return r.result(), nil
}

type releaseRun struct {
	in  model.ReleaseInput
	opt model.ReleaseOptions
	ref model.ReleaseRef

	phase, status, reason string
	pending               []string
	plan                  model.ReleasePlan
	approval              model.ReleaseApprovalOut
	approvers             []string
	evidence              []string
	rollbackID            string
	escalations           []string // Inbox escalation items raised by this run

	decisions        []model.SignalPayload
	cancelRequested  bool
	cancelReason     string
	rollbackRequest  *model.SignalPayload
	ignored          []model.IgnoredSignalNote
	deployingStarted bool
}

// Version markers (workflow.GetVersion) of the release workflows; see README "Versioning".
const (
	changeApprovalRepoll  = "rel-approval-repoll"
	versionApprovalRepoll = workflow.Version(1)
	// rel-rollback-errors: StartRollback / FinishRollback failures are recorded on the platform where the state
	// machine allows it and escalated through the Inbox (they were dropped / only kept locally before).
	changeRollbackErrors  = "rel-rollback-errors"
	versionRollbackErrors = workflow.Version(1)
	// rel-rollback-notify: a successful rollback signals `release_rolled_back` to the WorkItemLifecycle of every included
	// item that is not done yet (it moves to rolled_back for rework instead of waiting for verification until timeout).
	changeRollbackNotify  = "rel-rollback-notify"
	versionRollbackNotify = workflow.Version(1)
)

func (r *releaseRun) listen(ctx workflow.Context) {
	workflow.Go(ctx, func(gctx workflow.Context) {
		sel := workflow.NewSelector(gctx)
		for _, name := range model.ReleaseSignals {
			n := name
			sel.AddReceive(workflow.GetSignalChannel(gctx, n), func(c workflow.ReceiveChannel, _ bool) {
				var p model.SignalPayload
				c.Receive(gctx, &p)
				r.onSignal(n, p)
			})
		}
		for {
			sel.Select(gctx)
		}
	})
}

func (r *releaseRun) onSignal(name string, p model.SignalPayload) {
	switch name {
	case model.SignalCancel:
		if r.deployingStarted {
			r.ignored = append(r.ignored, model.IgnoredSignalNote{Name: name, Actor: p.Actor, Reason: "cancel is only possible before deploying; use rollback"})
			return
		}
		if !r.cancelRequested {
			r.cancelRequested, r.cancelReason = true, p.Str("reason")
			if r.cancelReason == "" {
				r.cancelReason = "cancelled by " + p.Actor
			}
		}
		return
	}
	if !humanActor(p.Actor) {
		r.ignored = append(r.ignored, model.IgnoredSignalNote{Name: name, Actor: p.Actor, Reason: "approvals and rollbacks require a human actor"})
		return
	}
	switch name {
	case model.SignalApprovalDecided:
		r.decisions = append(r.decisions, p)
	case model.SignalRollback:
		if !r.deployingStarted {
			r.ignored = append(r.ignored, model.IgnoredSignalNote{Name: name, Actor: p.Actor, Reason: "nothing deployed yet; use cancel"})
			return
		}
		if r.rollbackRequest == nil {
			c := p
			r.rollbackRequest = &c
		}
	}
}

func (r *releaseRun) describe() model.ReleaseDescribe {
	d := model.ReleaseDescribe{
		Phase: r.phase, Status: r.status, PendingSignals: append([]string{}, r.pending...), ReleaseID: r.in.ReleaseID, DeploymentID: r.in.DeploymentID,
		Version: r.plan.Version, Environment: r.plan.EnvironmentName, Production: r.plan.Production, MaxTier: r.plan.MaxTier, RequiredApprovals: r.plan.RequiredApprovals,
		InboxItemID: r.approval.InboxItemID, Approvers: append([]string{}, r.approvers...), EvidenceIDs: append([]string{}, r.evidence...), RollbackID: r.rollbackID, Reason: r.reason,
		Ignored: append([]model.IgnoredSignalNote{}, r.ignored...),
	}
	if r.phase == model.RelPhaseDeploy || r.phase == model.RelPhaseVerify {
		d.PendingSignals = append(d.PendingSignals, model.SignalRollback)
	}
	if !r.deployingStarted && !r.cancelRequested && r.phase != model.RelPhaseDone {
		d.PendingSignals = append(d.PendingSignals, model.SignalCancel)
	}
	return d
}

func (r *releaseRun) result() model.ReleaseResult {
	return model.ReleaseResult{Status: r.status, Phase: r.phase, Reason: r.reason, EvidenceIDs: append([]string{}, r.evidence...), RollbackID: r.rollbackID}
}

// driverCtx: driver runs are never retried by Temporal (a failed deploy is a result; a lost worker = failed run).
func driverCtx(ctx workflow.Context, timeout time.Duration) workflow.Context {
	return workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout: timeout, HeartbeatTimeout: 2 * time.Minute, RetryPolicy: &temporal.RetryPolicy{MaximumAttempts: 1},
	})
}

func (r *releaseRun) transition(ctx workflow.Context, to, reason string, detail map[string]any) error {
	return workflow.ExecuteActivity(platformCtx(ctx), a.TransitionRelease, model.ReleaseTransitionIn{Ref: r.ref, To: to, Reason: reason, Actor: model.ReleaseActor, Detail: detail}).Get(ctx, nil)
}

// finish records a terminal status (best effort transition on a disconnected context).
func (r *releaseRun) finish(ctx workflow.Context, status, platformStatus, reason string) {
	r.status, r.reason, r.phase, r.pending = status, reason, model.RelPhaseDone, nil
	if platformStatus == "" {
		return
	}
	dctx, _ := workflow.NewDisconnectedContext(ctx)
	if err := r.transition(dctx, platformStatus, reason, nil); err != nil {
		workflow.GetLogger(ctx).Error("release transition failed", "to", platformStatus, "error", err)
	}
}

func (r *releaseRun) run(ctx workflow.Context) {
	// ---- pre-checks (+ freeze windows as durable timers)
	frozenSince := workflow.Now(ctx)
	for {
		r.phase = model.RelPhasePrepare
		r.plan = model.ReleasePlan{} // decode into a fresh value: omitted fields must not survive from the last call
		if err := workflow.ExecuteActivity(platformCtx(ctx), a.PrepareRelease, r.ref).Get(ctx, &r.plan); err != nil {
			r.finish(ctx, model.RelFailed, model.RelFailed, "pre-checks could not run: "+err.Error())
			return
		}
		if !r.plan.Ready {
			r.finish(ctx, model.RelFailed, model.RelFailed, "pre-checks failed: "+strings.Join(r.plan.Blockers, "; "))
			return
		}
		if r.plan.FrozenUntil == "" {
			break
		}
		until, err := time.Parse(time.RFC3339, r.plan.FrozenUntil)
		if err != nil {
			r.finish(ctx, model.RelFailed, model.RelFailed, "invalid frozen_until "+r.plan.FrozenUntil)
			return
		}
		now := workflow.Now(ctx)
		if until.Sub(frozenSince) > r.opt.FreezeMaxWait {
			r.finish(ctx, model.RelFailed, model.RelFailed, fmt.Sprintf("freeze window until %s exceeds the maximum wait of %s", r.plan.FrozenUntil, r.opt.FreezeMaxWait))
			return
		}
		r.phase, r.pending = model.RelPhaseFrozen, []string{model.SignalCancel}
		wait := until.Sub(now) + time.Second
		if wait < time.Minute {
			wait = time.Minute // the platform still reports a freeze: never spin
		}
		_, _ = workflow.AwaitWithTimeout(ctx, wait, func() bool { return r.cancelRequested })
		r.pending = nil
		if r.cancelRequested {
			r.finish(ctx, model.RelCancelled, model.RelCancelled, r.cancelReason)
			return
		}
	}
	if r.cancelRequested {
		r.finish(ctx, model.RelCancelled, model.RelCancelled, r.cancelReason)
		return
	}

	// ---- approval (Inbox)
	if !r.approve(ctx) {
		return
	}
	if err := r.transition(ctx, model.RelApproved, "approved", map[string]any{"approvers": r.approvers, "inbox_item_id": r.approval.InboxItemID, "auto": r.approval.AutoApproved}); err != nil {
		r.finish(ctx, model.RelFailed, "", "transition approved failed: "+err.Error())
		return
	}
	r.status = model.RelApproved
	if r.cancelRequested {
		r.finish(ctx, model.RelCancelled, model.RelCancelled, r.cancelReason)
		return
	}

	// ---- deploy
	r.deployingStarted = true
	r.phase, r.status = model.RelPhaseDeploy, model.RelDeploying
	if err := r.transition(ctx, model.RelDeploying, "deploy started", map[string]any{"driver": r.plan.Driver}); err != nil {
		r.finish(ctx, model.RelFailed, "", "transition deploying failed: "+err.Error())
		return
	}
	var dep model.RunDeploymentOut
	err := workflow.ExecuteActivity(driverCtx(ctx, r.opt.DeployTimeout), a.RunDeployment, model.RunDeploymentIn{
		TenantID: r.ref.TenantID, ReleaseID: r.ref.ReleaseID, DeploymentID: r.ref.DeploymentID, Environment: r.plan.EnvironmentName, Driver: r.plan.Driver, Config: r.plan.TargetConfig,
		Mode: deploy.ModeDeploy, Version: r.plan.Version, Artifacts: r.plan.Artifacts,
	}).Get(ctx, &dep)
	if err != nil {
		dep = model.RunDeploymentOut{Error: "deploy activity failed: " + err.Error()}
	}
	if !dep.OK {
		r.failAndRollback(ctx, "deploy failed: "+dep.Error)
		return
	}
	if r.rollbackRequest != nil {
		r.manualRollback(ctx)
		return
	}

	// ---- post-deploy verification → typed evidence
	r.phase, r.status = model.RelPhaseVerify, model.RelVerifying
	if err := r.transition(ctx, model.RelVerifying, "deployed; verifying", nil); err != nil {
		r.failAndRollback(ctx, "transition verifying failed: "+err.Error())
		return
	}
	var ver model.VerifyOut
	vctx := driverCtx(ctx, r.opt.VerifyTimeout)
	if err := workflow.ExecuteActivity(vctx, a.VerifyDeployment, model.VerifyIn{TenantID: r.ref.TenantID, DeploymentID: r.ref.DeploymentID, Driver: r.plan.Driver, Config: r.plan.TargetConfig}).Get(ctx, &ver); err != nil {
		ver = model.VerifyOut{Failure: "verification activity failed: " + err.Error()}
	}
	for _, k := range ver.Kinds {
		if k.NotRun {
			continue // not_run is never evidence of anything (docs/00 §4 #3)
		}
		var rec model.RecordEvidenceOut
		if err := workflow.ExecuteActivity(platformCtx(ctx), a.RecordProductionEvidence, model.RecordEvidenceIn{TenantID: r.ref.TenantID, DeploymentID: r.ref.DeploymentID, Result: k}).Get(ctx, &rec); err != nil {
			ver.Passed, ver.Failure = false, strings.TrimPrefix(ver.Failure+"; evidence "+k.Kind+" not recorded: "+err.Error(), "; ")
			continue
		}
		r.evidence = append(r.evidence, rec.EvidenceID)
	}
	if !ver.Passed {
		r.failAndRollback(ctx, "verification failed: "+ver.Failure)
		return
	}
	if r.rollbackRequest != nil {
		r.manualRollback(ctx)
		return
	}

	// ---- released
	if err := r.transition(ctx, model.RelReleased, "verified", map[string]any{"evidence_ids": r.evidence}); err != nil {
		r.failAndRollback(ctx, "transition released failed: "+err.Error())
		return
	}
	r.status, r.phase, r.pending = model.RelReleased, model.RelPhaseDone, nil
	r.notifyWorkItems(ctx)
}

// approve requests the Inbox approval and waits for a valid decision. Returns false when the run ended.
func (r *releaseRun) approve(ctx workflow.Context) bool {
	r.phase = model.RelPhaseApproval
	if err := workflow.ExecuteActivity(platformCtx(ctx), a.RequestReleaseApproval, r.ref).Get(ctx, &r.approval); err != nil {
		r.finish(ctx, model.RelFailed, model.RelFailed, "approval request failed: "+err.Error())
		return false
	}
	if r.approval.AutoApproved {
		r.approvers = []string{"rule:auto-approve"}
		return true
	}
	required := r.approval.RequiredApprovals
	if r.plan.RequiredApprovals > required {
		required = r.plan.RequiredApprovals
	}
	if required < 1 {
		required = 1
	}
	deadline := workflow.Now(ctx).Add(r.opt.ApprovalTimeout)
	consumed := 0
	// rel-approval-repoll: the platform sends approval_decided once per decision; when its record was unavailable
	// or not final yet, re-read GetReleaseApproval on a bounded backoff instead of waiting for a signal that may
	// never come again.
	repoll := workflow.GetVersion(ctx, changeApprovalRepoll, workflow.DefaultVersion, versionApprovalRepoll) >= versionApprovalRepoll
	var backoff time.Duration // > 0 ⇒ a platform re-read is pending
	var last model.SignalPayload
	for {
		remaining := deadline.Sub(workflow.Now(ctx))
		r.pending = []string{model.SignalApprovalDecided}
		ok, recheck := remaining > 0, false
		if ok {
			wait := remaining
			if backoff > 0 && backoff < wait {
				wait = backoff
			}
			var err error
			ok, err = workflow.AwaitWithTimeout(ctx, wait, func() bool { return r.cancelRequested || r.nextDecision(consumed) >= 0 })
			if err != nil {
				ok = false
			} else if !ok && wait < remaining {
				recheck = true // backoff elapsed before the deadline: re-read the platform record
			}
		}
		r.pending = nil
		if r.cancelRequested {
			r.finish(ctx, model.RelCancelled, model.RelCancelled, r.cancelReason)
			return false
		}
		p := last
		if !recheck {
			if !ok {
				r.finish(ctx, model.RelExpired, model.RelRejected, fmt.Sprintf("approval expired after %s (inbox %s)", r.opt.ApprovalTimeout, r.approval.InboxItemID))
				return false
			}
			i := r.nextDecision(consumed)
			consumed = i + 1
			p = r.decisions[i]
			if p.Decision() != "approved" {
				r.finish(ctx, model.RelRejected, model.RelRejected, fmt.Sprintf("rejected by %s: %s", p.Actor, p.Str("comment")))
				return false
			}
			last = p
		}
		// defense in depth: the platform's record must show the decision with enough DISTINCT human approvers
		var st model.ApprovalStatusOut
		if err := workflow.ExecuteActivity(platformCtx(ctx), a.GetReleaseApproval, model.ApprovalStatusIn{TenantID: r.ref.TenantID, ApprovalID: r.approval.ApprovalID}).Get(ctx, &st); err != nil {
			if !recheck {
				r.ignored = append(r.ignored, model.IgnoredSignalNote{Name: model.SignalApprovalDecided, Actor: p.Actor, Reason: "approval record unavailable: " + err.Error()})
			}
			if repoll {
				backoff = nextApprovalRepoll(backoff)
			}
			continue
		}
		if st.Decision == "rejected" || st.Decision == "expired" {
			r.finish(ctx, model.RelRejected, model.RelRejected, fmt.Sprintf("approval %s on the platform", st.Decision))
			return false
		}
		distinct := distinctHumans(st.Approvers)
		if st.RequiredApprovals > required {
			required = st.RequiredApprovals
		}
		if st.Decision != "approved" || len(distinct) < required {
			if !recheck {
				r.ignored = append(r.ignored, model.IgnoredSignalNote{Name: model.SignalApprovalDecided, Actor: p.Actor,
					Reason: fmt.Sprintf("approval not final on the platform (%s, %d/%d distinct approvers)", st.Decision, len(distinct), required)})
			}
			if repoll {
				backoff = nextApprovalRepoll(backoff)
			}
			continue
		}
		r.approvers = distinct
		return true
	}
}

// nextApprovalRepoll: 1m, 2m, 4m, … capped at 15m.
func nextApprovalRepoll(cur time.Duration) time.Duration {
	if cur <= 0 {
		return time.Minute
	}
	if cur *= 2; cur > 15*time.Minute {
		cur = 15 * time.Minute
	}
	return cur
}

// nextDecision: index of the first unconsumed decision for the pending inbox item (unkeyed decisions match), or -1.
func (r *releaseRun) nextDecision(from int) int {
	for i := from; i < len(r.decisions); i++ {
		id := r.decisions[i].Str("inbox_item_id")
		if id == "" || id == r.approval.InboxItemID {
			return i
		}
	}
	return -1
}

func distinctHumans(xs []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, x := range xs {
		k := strings.ToLower(strings.TrimSpace(x))
		if k == "" || seen[k] || !humanActor(k) {
			continue
		}
		seen[k] = true
		out = append(out, x)
	}
	sort.Strings(out)
	return out
}

func (r *releaseRun) failAndRollback(ctx workflow.Context, reason string) {
	r.status, r.reason = model.RelFailed, reason
	if err := r.transition(ctx, model.RelFailed, reason, nil); err != nil {
		workflow.GetLogger(ctx).Error("release transition failed", "to", model.RelFailed, "error", err)
	}
	r.rollback(ctx, "automatic", reason, model.ReleaseActor, reason)
}

func (r *releaseRun) manualRollback(ctx workflow.Context) {
	p := r.rollbackRequest
	reason := p.Str("reason")
	if reason == "" {
		reason = "manual rollback by " + p.Actor
	}
	r.rollback(ctx, "manual", reason, p.Actor, "")
}

// rollback executes the recorded rollback plan (shared by ReleaseWorkflow and RollbackWorkflow).
func (r *releaseRun) rollback(ctx workflow.Context, trigger, reason, actor, cause string) {
	r.phase, r.pending = model.RelPhaseRollback, nil
	prefix := ""
	if cause != "" {
		prefix = cause + "; "
	}
	checked := workflow.GetVersion(ctx, changeRollbackErrors, workflow.DefaultVersion, versionRollbackErrors) >= versionRollbackErrors
	var run model.RollbackRunOut
	if err := workflow.ExecuteActivity(platformCtx(ctx), a.StartRollback, model.StartRollbackIn{Ref: r.ref, Trigger: trigger, Reason: reason, RequestedBy: actor}).Get(ctx, &run); err != nil {
		msg := prefix + "rollback could not start: " + err.Error()
		if checked {
			// platformCtx already retried the call; a deploying/verifying release is marked failed on the platform
			// (released → failed is not a valid transition) and a human is paged: the deployment is NOT rolled back
			if r.status == model.RelDeploying || r.status == model.RelVerifying {
				if terr := r.transition(ctx, model.RelFailed, msg, nil); terr != nil {
					workflow.GetLogger(ctx).Error("release transition failed", "to", model.RelFailed, "error", terr)
				}
			}
			r.escalate(ctx, "rollback could not start: "+err.Error(), map[string]any{"trigger": trigger, "reason": reason, "cause": cause})
		}
		r.status, r.reason, r.phase = model.RelFailed, msg, model.RelPhaseDone
		return
	}
	r.rollbackID = run.RollbackID
	finish := func(ok bool, msg string) {
		ferr := workflow.ExecuteActivity(platformCtx(ctx), a.FinishRollback, model.FinishRollbackIn{TenantID: r.ref.TenantID, RollbackID: run.RollbackID, Succeeded: ok, Error: msg}).Get(ctx, nil)
		r.phase = model.RelPhaseDone
		if ok {
			r.status, r.reason = model.RelRolledBack, prefix+fmt.Sprintf("rolled back (%s) to %s", trigger, firstNonEmpty(run.Plan.ToVersion, run.Plan.Strategy))
			if workflow.GetVersion(ctx, changeRollbackNotify, workflow.DefaultVersion, versionRollbackNotify) >= versionRollbackNotify {
				r.notifyRolledBack(ctx, r.reason)
			}
		} else {
			r.status, r.reason = model.RelFailed, prefix+"rollback failed: "+msg
		}
		if !checked {
			return
		}
		if ferr != nil {
			// the target was (or was not) rolled back but the platform record says otherwise: a human reconciles it
			r.reason += "; rollback result not recorded: " + ferr.Error()
			r.escalate(ctx, "rollback "+run.RollbackID+" finished but could not be recorded: "+ferr.Error(), map[string]any{"rollback_id": run.RollbackID, "succeeded": ok, "error": msg})
		} else if !ok {
			r.escalate(ctx, "rollback "+run.RollbackID+" failed: "+msg, map[string]any{"rollback_id": run.RollbackID, "strategy": run.Plan.Strategy})
		}
	}
	if run.Plan.Strategy == "" || run.Plan.Strategy == "none" {
		finish(false, "no rollback plan")
		return
	}
	env := r.plan.EnvironmentName
	if env == "" {
		env = run.EnvironmentID
	}
	var out model.RunDeploymentOut
	if err := workflow.ExecuteActivity(driverCtx(ctx, r.opt.DeployTimeout), a.RunRollback, model.RunRollbackIn{TenantID: r.ref.TenantID, ReleaseID: r.ref.ReleaseID, Environment: env, Run: run}).Get(ctx, &out); err != nil {
		out = model.RunDeploymentOut{Error: "rollback activity failed: " + err.Error()}
	}
	finish(out.OK, out.Error)
}

// escalate pages a human through the Inbox (best effort: the run's own status is already recorded).
func (r *releaseRun) escalate(ctx workflow.Context, reason string, diagnosis map[string]any) {
	d := map[string]any{"release_id": r.ref.ReleaseID, "deployment_id": r.ref.DeploymentID}
	for k, v := range diagnosis {
		d[k] = v
	}
	var id string
	if err := workflow.ExecuteActivity(bestEffortCtx(ctx), a.Escalate, model.EscalateIn{Scope: r.in.Scope, TaskID: r.ref.DeploymentID, Reason: reason, Diagnosis: d}).Get(ctx, &id); err != nil {
		workflow.GetLogger(ctx).Warn("release escalation failed", "error", err)
		return
	}
	r.escalations = append(r.escalations, id)
}

// notifyWorkItems tells every included work item's lifecycle that a deployment verified (it re-evaluates G5/G6);
// items without a running lifecycle are finalized by the platform (which only transitions when gates pass).
func (r *releaseRun) notifyWorkItems(ctx workflow.Context) {
	var orphans []string
	for _, w := range r.plan.WorkItems {
		if w.Status == "done" {
			continue
		}
		p := model.SignalPayload{Actor: model.ReleaseActor, Data: map[string]any{"release_id": r.ref.ReleaseID, "deployment_id": r.ref.DeploymentID, "environment_id": r.plan.EnvironmentID, "production": r.plan.Production}}
		if err := workflow.SignalExternalWorkflow(ctx, model.WorkflowID(r.ref.TenantID, w.WorkItemID), "", model.SignalReleaseVerified, p).Get(ctx, nil); err != nil {
			orphans = append(orphans, w.WorkItemID)
		}
	}
	if len(orphans) == 0 {
		return
	}
	var out []model.Finalization
	if err := workflow.ExecuteActivity(bestEffortCtx(ctx), a.FinalizeWorkItems, model.FinalizeIn{TenantID: r.ref.TenantID, DeploymentID: r.ref.DeploymentID, WorkItemIDs: orphans}).Get(ctx, &out); err != nil {
		workflow.GetLogger(ctx).Warn("finalize work items failed (best effort)", "error", err)
	}
}

// notifyRolledBack tells the lifecycle of every included, not-done work item that this deployment was rolled back
// (best effort: an item without a running lifecycle stays `releasing` and can be put into another release).
func (r *releaseRun) notifyRolledBack(ctx workflow.Context, reason string) {
	for _, w := range r.plan.WorkItems {
		if w.Status == "done" {
			continue
		}
		p := model.SignalPayload{Actor: model.ReleaseActor, Data: map[string]any{"release_id": r.ref.ReleaseID, "deployment_id": r.ref.DeploymentID, "environment_id": r.plan.EnvironmentID, "reason": reason}}
		if err := workflow.SignalExternalWorkflow(ctx, model.WorkflowID(r.ref.TenantID, w.WorkItemID), "", model.SignalReleaseRolledBack, p).Get(ctx, nil); err != nil {
			workflow.GetLogger(ctx).Info("work item lifecycle not running for rollback notice", "work_item", w.WorkItemID, "error", err)
		}
	}
}

func firstNonEmpty(xs ...string) string {
	for _, x := range xs {
		if x != "" {
			return x
		}
	}
	return ""
}
