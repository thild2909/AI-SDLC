package workflows

import (
	"fmt"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
)

// wil-delegation (agent self-delegation, docs/03 §5.1): a running agent's harness forwards a sub-task request
// (OrchestratorService.DelegateTask → `delegate_task` signal). The lifecycle validates it deterministically
// (domain.ValidateDelegation: live parent lease, role / SE policy, depth / fan-out / per-work-item limits, budget
// inheritance, ownership ⊆ parent and disjoint from every other writer, same tenant + work item), registers the child
// task on the platform (DelegatedTasks port — the sealed plan and its hash never change, so project-level re-planning
// stays human-gated), and runs it in a coroutine: lease (ClaimTask) → harness session (RunDelegatedTask, lease renewed)
// → the child role's task gates → completed (orchestrator-only, gate summary hash) or cancelled. The parent's harness
// polls GetDelegation (`delegations` query) and gets the child's result / evidence / head commit; the parent can not be
// verified while a child is open (verifyTask), a running child's paths are not leasable by other plan tasks
// (grantLease), and compensation / re-planning cancels open children. Every decision is an event (audit).
const (
	changeDelegation  = "wil-delegation"
	versionDelegation = workflow.Version(1)
)

func (s *lifecycle) delegationOpts() *model.DelegationOptions {
	if s.opt.Delegation == nil || !s.opt.Delegation.Enabled {
		return nil
	}
	return s.opt.Delegation
}

// startDelegation registers the `delegations` query and the request/cancel signal loop (root context: it outlives
// the cancellable run context; children run on their own cancellable contexts).
func (s *lifecycle) startDelegation(root workflow.Context) error {
	if err := workflow.SetQueryHandler(root, model.QueryDelegations, func() ([]model.DelegationState, error) {
		out := make([]model.DelegationState, 0, len(s.delegations))
		for _, d := range s.delegations {
			out = append(out, *d)
		}
		return out, nil
	}); err != nil {
		return err
	}
	s.delegCancel = map[string]workflow.CancelFunc{}
	workflow.Go(root, func(gctx workflow.Context) {
		reqs := workflow.GetSignalChannel(gctx, model.SignalDelegateTask)
		cancels := workflow.GetSignalChannel(gctx, model.SignalCancelDelegation)
		for {
			sel := workflow.NewSelector(gctx)
			sel.AddReceive(reqs, func(c workflow.ReceiveChannel, _ bool) {
				var r model.DelegationRequest
				c.Receive(gctx, &r)
				s.onDelegate(gctx, r)
			})
			sel.AddReceive(cancels, func(c workflow.ReceiveChannel, _ bool) {
				var r model.DelegationCancel
				c.Receive(gctx, &r)
				s.onCancelDelegation(gctx, r)
			})
			sel.Select(gctx)
		}
	})
	return nil
}

func (s *lifecycle) delegationByKey(key string) *model.DelegationState {
	for _, d := range s.delegations {
		if key != "" && d.IdempotencyKey == key {
			return d
		}
	}
	return nil
}

func (s *lifecycle) delegationByChild(taskID string) *model.DelegationState {
	for _, d := range s.delegations {
		if d.ChildTaskID != "" && d.ChildTaskID == taskID {
			return d
		}
	}
	return nil
}

// delegationParent resolves the requesting task: a leased plan task, or a running child (nested delegation).
func (s *lifecycle) delegationParent(platformID string) *domain.DelegationParent {
	if t := s.byPlatformID(platformID); t != nil {
		if t.Status != domain.TaskLeased {
			return nil
		}
		pt, _ := s.plan.Task(t.ID)
		return &domain.DelegationParent{TaskID: platformID, RootTaskID: platformID, FencingToken: t.FencingToken, OwnershipPaths: pt.OwnershipPaths,
			SideEffect: pt.SideEffect, Budget: pt.Budget}
	}
	if d := s.delegationByChild(platformID); d != nil && d.Status == domain.DelegationRunning {
		b := d.Budget
		return &domain.DelegationParent{TaskID: platformID, RootTaskID: d.RootTaskID, Depth: d.Depth, FencingToken: d.FencingToken,
			OwnershipPaths: d.OwnershipPaths, SideEffect: d.SideEffect, Budget: &b}
	}
	return nil
}

// ancestors: the delegation chain above a task (its own paths are lent to its descendants, not conflicts).
func (s *lifecycle) ancestors(platformID string) map[string]bool {
	out := map[string]bool{}
	for cur := platformID; ; {
		d := s.delegationByChild(cur)
		if d == nil || out[d.ID] {
			return out
		}
		out[d.ID] = true
		cur = d.ParentTaskID
	}
}

func (s *lifecycle) openChildren(exclude map[string]bool) ([]domain.OpenChild, int) {
	var out []domain.OpenChild
	accepted := 0
	for _, d := range s.delegations {
		if d.Status == domain.DelegationRejected {
			continue
		}
		accepted++
		if exclude[d.ID] {
			continue
		}
		out = append(out, domain.OpenChild{ParentTaskID: d.ParentTaskID, Status: d.Status, OwnershipPaths: d.OwnershipPaths, Budget: d.Budget})
	}
	return out, accepted
}

func (s *lifecycle) leasedTasks() []domain.LeasedTask {
	var out []domain.LeasedTask
	for _, id := range s.plan.TaskIDs() {
		if t := s.tasks[id]; t != nil && t.Status == domain.TaskLeased {
			pt, _ := s.plan.Task(id)
			out = append(out, domain.LeasedTask{TaskID: t.PlatformID, OwnershipPaths: pt.OwnershipPaths})
		}
	}
	return out
}

// openDelegationsOf: open children of a task (the parent can not be verified before they finish).
func (s *lifecycle) openDelegationsOf(platformID string) []string {
	var out []string
	for _, d := range s.delegations {
		if d.ParentTaskID == platformID && domain.DelegationOpen(d.Status) {
			out = append(out, d.ID)
		}
	}
	return out
}

// delegatedPathConflict: a plan task may not be leased while an open child (of another task) writes its paths.
func (s *lifecycle) delegatedPathConflict(t *domain.TaskState) string {
	pt, _ := s.plan.Task(t.ID)
	for _, d := range s.delegations {
		if !domain.DelegationOpen(d.Status) || d.RootTaskID == t.PlatformID {
			continue
		}
		if x := domain.OwnershipConflict(pt.OwnershipPaths, d.OwnershipPaths); x != nil {
			return fmt.Sprintf("ownership %s is delegated to open sub-task %s (%s)", x[0], d.ID, x[1])
		}
	}
	return ""
}

func (s *lifecycle) onDelegate(ctx workflow.Context, r model.DelegationRequest) {
	if s.delegationByKey(r.IdempotencyKey) != nil {
		return // duplicate request: the first decision stands
	}
	d := &model.DelegationState{ID: fmt.Sprintf("dg-%d", len(s.delegations)+1), IdempotencyKey: r.IdempotencyKey, ParentTaskID: r.ParentTaskID,
		Role: r.Role, Goal: r.Goal, OwnershipPaths: r.OwnershipPaths, SideEffect: r.SideEffect, RequestedBy: r.RequestedBy}
	others, accepted := s.openChildren(s.ancestors(r.ParentTaskID)) // before d joins the list
	s.delegations = append(s.delegations, d)
	reject := func(reason string) {
		d.Status, d.Reason = domain.DelegationRejected, reason
		s.emit(ctx, "task.delegation_rejected", map[string]any{"delegation_id": d.ID, "parent_task_id": d.ParentTaskID, "role": d.Role, "reason": reason,
			"requested_by": d.RequestedBy})
	}
	opt := s.delegationOpts()
	switch {
	case opt == nil:
		reject("delegation is not enabled for this work item")
		return
	case r.IdempotencyKey == "":
		reject("idempotency_key is required")
		return
	case r.TenantID != s.in.Scope.TenantID || r.WorkItemID != s.in.WorkItemID:
		reject("tenant / work item mismatch")
		return
	case s.phase != model.PhaseInProgress:
		reject("the work item is not executing (phase " + s.phase + ")")
		return
	}
	parent := s.delegationParent(r.ParentTaskID)
	v := domain.ValidateDelegation(parent, domain.DelegationAsk{ParentFencingToken: r.ParentFencingToken, Role: r.Role, Goal: r.Goal,
		OwnershipPaths: r.OwnershipPaths, SideEffect: r.SideEffect, Budget: r.Budget}, others, s.leasedTasks(), accepted, opt.Limits)
	if !v.OK {
		reject(v.Reason)
		return
	}
	d.RootTaskID, d.Depth, d.Budget, d.OwnershipPaths, d.Status = parent.RootTaskID, v.Depth, v.Budget, v.Paths, domain.DelegationAccepted
	if d.SideEffect == "" {
		d.SideEffect = "SE1"
	}
	var out model.DelegatedTaskOut
	err := workflow.ExecuteActivity(delegationCtx(ctx), a.AddDelegatedTask, model.DelegatedTaskIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, ParentTaskID: d.ParentTaskID,
		DelegationID: d.ID, Role: d.Role, Title: "delegated: " + trunc(d.Goal, 120), OwnershipPaths: d.OwnershipPaths, SideEffect: d.SideEffect, Depth: d.Depth,
		Budget: d.Budget, IdempotencyKey: d.IdempotencyKey, RequestedBy: d.RequestedBy}).Get(ctx, &out)
	if err != nil || out.TaskID == "" {
		reject("the child task could not be registered: " + errText(err, "no task id"))
		return
	}
	d.ChildTaskID = out.TaskID
	s.emit(ctx, "task.delegated", map[string]any{"delegation_id": d.ID, "parent_task_id": d.ParentTaskID, "child_task_id": d.ChildTaskID, "role": d.Role,
		"depth": d.Depth, "ownership_paths": d.OwnershipPaths, "side_effect_class": string(d.SideEffect), "budget": d.Budget, "plan_hash": s.plan.PlanHash,
		"requested_by": d.RequestedBy, "reason": r.Reason})
	cctx, cancel := workflow.WithCancel(ctx)
	s.delegCancel[d.ID] = cancel
	contractJSON := r.ContractJSON
	workflow.Go(cctx, func(c workflow.Context) { s.runDelegation(c, d, contractJSON) })
}

func (s *lifecycle) onCancelDelegation(ctx workflow.Context, r model.DelegationCancel) {
	for _, d := range s.delegations {
		if (r.DelegationID != "" && d.ID == r.DelegationID) || (r.IdempotencyKey != "" && d.IdempotencyKey == r.IdempotencyKey) {
			if !domain.DelegationOpen(d.Status) {
				return
			}
			d.Reason = fmt.Sprintf("cancelled by %s: %s", r.Actor, r.Reason)
			if cancel := s.delegCancel[d.ID]; cancel != nil {
				cancel() // the child coroutine settles it (cancels the session, releases the lease)
				return
			}
			s.settleDelegation(ctx, d, domain.DelegationCancelled, d.Reason)
			return
		}
	}
}

// runDelegation: lease → harness session → task gates → completed | failed | cancelled.
func (s *lifecycle) runDelegation(ctx workflow.Context, d *model.DelegationState, contractJSON string) {
	opt := s.delegationOpts()
	dctx, _ := workflow.NewDisconnectedContext(ctx)
	var l model.Lease
	holder := "delegation:" + d.ID
	if err := workflow.ExecuteActivity(platformCtx(ctx), a.ClaimTask, model.ClaimIn{TenantID: s.in.Scope.TenantID, TaskID: d.ChildTaskID, Holder: holder, TTLSec: s.opt.LeaseTTLSeconds}).Get(ctx, &l); err != nil || !l.Granted || l.FencingToken <= 0 {
		if ctx.Err() != nil {
			s.settleDelegation(dctx, d, domain.DelegationCancelled, firstNonEmpty(d.Reason, "cancelled"))
			return
		}
		s.settleDelegation(dctx, d, domain.DelegationFailed, "lease not granted: "+errText(err, "held by another worker"))
		return
	}
	d.FencingToken, d.Status = l.FencingToken, domain.DelegationRunning
	s.emit(ctx, "delegation.started", map[string]any{"delegation_id": d.ID, "child_task_id": d.ChildTaskID, "fencing_token": l.FencingToken})
	runTimeout := 2 * time.Hour
	if opt != nil && opt.RunTimeout > 0 {
		runTimeout = opt.RunTimeout
	}
	in := model.RunDelegatedIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, TaskID: d.ChildTaskID, Holder: holder, FencingToken: l.FencingToken,
		TTLSec: s.opt.LeaseTTLSeconds, ContractJSON: contractJSON, OwnershipPaths: d.OwnershipPaths, Budget: d.Budget, IdempotencyKey: "delegation:" + d.IdempotencyKey,
		PollInterval: s.opt.GraphPollInterval}
	if opt != nil {
		in.AdapterHint, in.SandboxProfile = opt.AdapterHint, opt.SandboxProfile
	}
	var out model.RunDelegatedOut
	err := workflow.ExecuteActivity(delegationRunCtx(ctx, s.opt.GraphPollInterval, runTimeout), a.RunDelegatedTask, in).Get(ctx, &out)
	d.SessionID, d.EvidenceIDs, d.HeadCommit, d.OutputJSON = out.SessionID, out.EvidenceIDs, out.HeadCommit, out.OutputJSON
	switch {
	case ctx.Err() != nil || temporal.IsCanceledError(err):
		s.settleDelegation(dctx, d, domain.DelegationCancelled, firstNonEmpty(d.Reason, "cancelled"))
	case err != nil:
		s.settleDelegation(dctx, d, domain.DelegationFailed, "child session failed: "+err.Error())
	case out.Outcome != "ready_for_verification":
		s.settleDelegation(dctx, d, domain.DelegationFailed, "child session "+out.Outcome+": "+out.Reason)
	default:
		var sum domain.GateSummary
		gates := domain.RoleTaskGates(s.tier, d.Role)
		if err := workflow.ExecuteActivity(platformCtx(dctx), a.EvaluateGates, model.GatesIn{Scope: s.in.Scope, TaskID: d.ChildTaskID, WorkItemID: s.in.WorkItemID, Tier: s.tier, Gates: gates}).Get(dctx, &sum); err != nil {
			s.settleDelegation(dctx, d, domain.DelegationFailed, "gate evaluation failed: "+err.Error())
			return
		}
		ev := domain.EvaluateGates(sum)
		if !ev.Passed {
			s.settleDelegation(dctx, d, domain.DelegationFailed, "task gates failed: "+ev.FailureSummary())
			return
		}
		t := &domain.TaskState{ID: d.ChildTaskID, PlatformID: d.ChildTaskID, FencingToken: d.FencingToken}
		if err := s.transitionTask(dctx, t, domain.TaskCompleted, "gates_passed", sum.SummaryHash); err != nil {
			s.settleDelegation(dctx, d, domain.DelegationFailed, "completion refused: "+err.Error())
			return
		}
		d.GateSummary, d.Summary = sum.SummaryHash, firstNonEmpty(out.Reason, "child task completed (gates passed)")
		// Emit before the delegation turns terminal: waiters (parent verification, workflow end) are released by the
		// status change, and a workflow that ends first would abandon the pending audit event.
		s.emit(dctx, "delegation.completed", map[string]any{"delegation_id": d.ID, "child_task_id": d.ChildTaskID, "gate_summary_hash": sum.SummaryHash,
			"evidence_ids": d.EvidenceIDs, "head_commit": d.HeadCommit})
		d.Status, d.FencingToken = domain.DelegationCompleted, 0
		delete(s.delegCancel, d.ID)
	}
}

// settleDelegation ends a delegation that did not complete: the child task is cancelled (lease released).
func (s *lifecycle) settleDelegation(ctx workflow.Context, d *model.DelegationState, status, reason string) {
	if !domain.DelegationOpen(d.Status) {
		return
	}
	if d.ChildTaskID != "" {
		t := &domain.TaskState{ID: d.ChildTaskID, PlatformID: d.ChildTaskID, FencingToken: d.FencingToken}
		if err := workflow.ExecuteActivity(bestEffortCtx(ctx), a.TransitionTask, model.TaskTransitionIn{TenantID: s.in.Scope.TenantID, TaskID: t.PlatformID,
			To: string(domain.TaskCancelled), Reason: "delegation_" + status, FencingToken: t.FencingToken}).Get(ctx, nil); err != nil {
			workflow.GetLogger(ctx).Warn("delegated task cancellation failed", "delegation", d.ID, "error", err)
		}
	}
	// Emit before the status turns terminal (see the completed path): the status change releases waiters.
	s.emit(ctx, "delegation."+status, map[string]any{"delegation_id": d.ID, "child_task_id": d.ChildTaskID, "reason": reason})
	d.Status, d.Reason, d.FencingToken = status, reason, 0
	if d.Summary == "" {
		d.Summary = reason
	}
	delete(s.delegCancel, d.ID)
}

// cancelOpenDelegations (compensation / re-plan): every open child is cancelled synchronously.
func (s *lifecycle) cancelOpenDelegations(ctx workflow.Context, reason string) {
	if s.delegV < versionDelegation {
		return
	}
	for _, d := range s.delegations {
		if !domain.DelegationOpen(d.Status) {
			continue
		}
		if cancel := s.delegCancel[d.ID]; cancel != nil {
			cancel()
		}
		s.settleDelegation(ctx, d, domain.DelegationCancelled, reason)
	}
}

// delegatedResultNodes: completed children's heads join the work item result (published with the plan tasks').
func (s *lifecycle) delegatedResultNodes() []model.GraphNode {
	var out []model.GraphNode
	for _, d := range s.delegations {
		if d.Status == domain.DelegationCompleted && d.HeadCommit != "" {
			out = append(out, model.GraphNode{TaskID: d.ChildTaskID, Status: "completed", EvidenceIDs: d.EvidenceIDs, SessionID: d.SessionID, HeadCommit: d.HeadCommit})
		}
	}
	return out
}

func delegationCtx(ctx workflow.Context) workflow.Context {
	return workflow.WithActivityOptions(ctx, workflow.ActivityOptions{StartToCloseTimeout: 30 * time.Second, RetryPolicy: retry(3, 10*time.Second)})
}

func delegationRunCtx(ctx workflow.Context, poll, runTimeout time.Duration) workflow.Context {
	if poll <= 0 {
		poll = 5 * time.Second
	}
	return workflow.WithActivityOptions(ctx, workflow.ActivityOptions{StartToCloseTimeout: runTimeout, HeartbeatTimeout: 3*poll + 30*time.Second,
		WaitForCancellation: true, RetryPolicy: retry(3, time.Minute)})
}

func errText(err error, def string) string {
	if err != nil {
		return err.Error()
	}
	return def
}

func trunc(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
