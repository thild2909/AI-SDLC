package workflows

import (
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
)

// Execution design (docs/03 §5.1, ARCHITECTURE §3): LangGraph coordinates the agents of the feature; it does not own
// leases or completion. The graph interrupts (GraphRun.status = "interrupted") whenever it needs the orchestrator:
//
//   - node "lease_requested"       → scheduler check (frontier + ownership) → WorkService.ClaimTask → lease + fencing
//     token handed back in the resume input; the graph node may only call HarnessService.StartTask with that token.
//   - node "awaiting_verification" → EvidenceService.EvaluateGates (task gates of the tier) → orchestrator-side
//     invariant check → TransitionTask(completed | needs_fix | escalated); verdict handed back.
//   - node "needs_input" / bare interrupt → InboxService.Ask → wait `answer` signal → answer handed back.
//
// One activity per interaction (no child workflow per task): task state lives in the graph checkpoint (LangGraph)
// and the platform; the lifecycle workflow only holds the mirror needed for scheduling and invariants. This keeps a
// single owner per concern and bounded history (MaxGraphSteps); per-task child workflows would duplicate the graph's
// coordination state.

func (s *lifecycle) execute(ctx workflow.Context) error {
	in := s.in
	s.inboxV = workflow.GetVersion(ctx, changeGraphInboxItems, workflow.DefaultVersion, versionGraphInboxItems)
	s.renewV = workflow.GetVersion(ctx, changeWaitLeaseRenewal, workflow.DefaultVersion, versionWaitLeaseRenewalV2)
	var snap model.GraphSnapshot
	if err := workflow.ExecuteActivity(platformCtx(ctx), a.StartGraph, model.StartGraphIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Plan: s.plan, Spec: s.spec, RepoRef: in.RepoRef, BaseCommit: in.BaseCommit}).Get(ctx, &snap); err != nil {
		return err
	}
	s.threadID = snap.ThreadID
	s.emit(ctx, "graph.started", map[string]any{"thread_id": snap.ThreadID, "plan_hash": s.plan.PlanHash})
	failures, processRestarts := 0, 0
	for step := 0; step < s.opt.MaxGraphSteps; step++ {
		if revoked := s.processExpiredLeases(ctx); len(revoked) > 0 {
			if err := s.resume(ctx, &snap, map[string]any{"revoked": revoked}); err != nil {
				return err
			}
			continue
		}
		switch snap.Status {
		case model.GraphRunning:
			var out model.AwaitGraphOut
			err := workflow.ExecuteActivity(graphAwaitCtx(ctx, s.opt.GraphPollInterval, s.opt.GraphRunTimeout), a.AwaitGraph, model.AwaitGraphIn{
				TenantID: in.Scope.TenantID, ThreadID: s.threadID, PollInterval: s.opt.GraphPollInterval, Renew: s.renewals(),
			}).Get(ctx, &out)
			if err != nil {
				return err
			}
			s.applyRenewals(out.Renewed)
			if len(out.Lost) > 0 {
				revoked := map[string]any{}
				for _, pid := range out.Lost {
					if t := s.byPlatformID(pid); t != nil {
						if err := s.recoverTask(ctx, t, "lease_expired"); err != nil {
							return err
						}
						revoked[t.ID] = "lease_lost"
					}
				}
				if err := s.resume(ctx, &snap, map[string]any{"revoked": revoked}); err != nil {
					return err
				}
				continue
			}
			snap = out.Snapshot
		case model.GraphCompleted:
			s.resultNodes = append([]model.GraphNode{}, snap.Nodes...)
			if s.delegV >= versionDelegation {
				s.resultNodes = append(s.resultNodes, s.delegatedResultNodes()...)
			}
			if domain.AllCompleted(s.plan, s.tasks) {
				s.emit(ctx, "graph.completed", map[string]any{"thread_id": s.threadID})
				return nil
			}
			// The graph claims completion, but completion is the orchestrator's to set (invariant 2).
			s.escalate(ctx, in.WorkItemID, "feature graph reported completion while tasks are not verified", map[string]any{"tasks": s.describe().Tasks})
			return stop(model.StatusFailed, "graph completed without orchestrator-verified tasks")
		case model.GraphCancelled:
			return stop(model.StatusCancelled, "feature graph was cancelled")
		case model.GraphInterrupted:
			input, err := s.handleInterrupt(ctx, snap)
			if err != nil {
				return err
			}
			if err := s.resume(ctx, &snap, input); err != nil {
				return err
			}
		default: // failed or unknown status
			if s.canReplan() && domain.IsSpecAttribution(snap.InterruptReason) {
				// a SPEC/plan-level failure is not fixed by restarting the same plan (wil-replan)
				return &replanRequest{trigger: "graph_failed_spec_attribution", reason: snap.InterruptReason}
			}
			if isGraphProcessRestart(snap) && processRestarts < maxGraphProcessRestarts &&
				workflow.GetVersion(ctx, changeGraphProcessRestart, workflow.DefaultVersion, versionGraphProcessRestart) >= versionGraphProcessRestart {
				processRestarts++
				s.emit(ctx, "graph.resumed_after_restart", map[string]any{"thread_id": s.threadID, "restarts": processRestarts, "reason": snap.InterruptReason})
			} else {
				failures++
			}
			if failures > s.opt.MaxGraphRestarts {
				diag := map[string]any{"thread_id": s.threadID, "status": snap.Status}
				if s.replanV >= versionReplan {
					diag["options"] = s.escalationOptions("retry", "cancel")
				}
				inbox := s.escalate(ctx, in.WorkItemID, fmt.Sprintf("feature graph failed %d time(s): %s", failures, snap.InterruptReason), diag)
				p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "graph failure escalation")
				if err != nil {
					return err
				}
				if replanDecision(p) && s.canReplan() {
					return &replanRequest{trigger: "human_replan", reason: fmt.Sprintf("feature graph failed %d time(s): %s", failures, snap.InterruptReason), by: p.Actor, guidance: p.Str("comment")}
				}
				if d := p.Decision(); d != "retry" && d != "approved" {
					return stop(model.StatusFailed, "feature graph failed; %s decided %q", p.Actor, d)
				}
				failures = 0
			}
			if err := workflow.ExecuteActivity(platformCtx(ctx), a.StartGraph, model.StartGraphIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Plan: s.plan, Spec: s.spec, RepoRef: in.RepoRef, BaseCommit: in.BaseCommit}).Get(ctx, &snap); err != nil {
				return err
			}
		}
	}
	return stop(model.StatusFailed, "feature graph exceeded %d orchestration steps", s.opt.MaxGraphSteps)
}

func (s *lifecycle) resume(ctx workflow.Context, snap *model.GraphSnapshot, input map[string]any) error {
	return workflow.ExecuteActivity(platformCtx(ctx), a.ResumeGraph, model.ResumeGraphIn{TenantID: s.in.Scope.TenantID, ThreadID: s.threadID, Input: input}).Get(ctx, snap)
}

// handleInterrupt answers every actionable node of an interrupted graph, in plan order (deterministic).
func (s *lifecycle) handleInterrupt(ctx workflow.Context, snap model.GraphSnapshot) (map[string]any, error) {
	leases, denied, verdicts, answers := map[string]any{}, map[string]any{}, map[string]any{}, map[string]any{}
	order := map[string]int{}
	for i, id := range s.plan.TaskIDs() {
		order[id] = i
	}
	nodes := append([]model.GraphNode{}, snap.Nodes...)
	sort.SliceStable(nodes, func(i, k int) bool { return rank(order, nodes[i].TaskID) < rank(order, nodes[k].TaskID) })
	if s.canReplan() {
		// a SPEC/plan-level attribution (harness escalation surfaced as a needs_input node, or a graph-level interrupt)
		// is answered by re-planning, not by asking a human to unblock the same plan (wil-replan)
		for _, n := range nodes {
			if t := s.tasks[n.TaskID]; t != nil && n.Status == model.NodeNeedsInput && domain.IsSpecAttribution(n.Outcome) {
				return nil, &replanRequest{trigger: "spec_attribution", reason: n.Outcome, taskID: t.ID}
			}
		}
		if domain.IsSpecAttribution(snap.InterruptReason) {
			return nil, &replanRequest{trigger: "spec_attribution", reason: snap.InterruptReason}
		}
	}
	// Phase order matters: blocking human waits first, then lease-expiry processing, then verifications, and lease
	// grants last — so a token is never handed to the graph after it may have expired during a human wait.
	actionable := 0
	for _, n := range nodes {
		switch n.Status {
		case model.NodeLeaseRequested, model.NodeAwaitingVerification, model.NodeNeedsInput:
			actionable++
			if s.tasks[n.TaskID] == nil {
				denied[n.TaskID] = "task is not in the sealed plan"
			}
		}
	}
	for _, n := range nodes {
		if t := s.tasks[n.TaskID]; t != nil && n.Status == model.NodeNeedsInput {
			q := n.Outcome
			if q == "" {
				q = snap.InterruptReason
			}
			if s.inboxV >= versionGraphInboxItems {
				if s.waitingInput == nil {
					s.waitingInput = map[string]bool{}
				}
				s.waitingInput[t.ID] = true
				ans, err := s.decideNeedsInput(ctx, t, n, q)
				delete(s.waitingInput, t.ID)
				if err != nil {
					return nil, err
				}
				answers[t.ID] = ans
				continue
			}
			ans, err := s.askAndWait(ctx, t.ID, t.PlatformID, q)
			if err != nil {
				return nil, err
			}
			answers[t.ID] = ans
		}
	}
	if actionable == 0 { // bare human-in-the-loop interrupt at graph level
		ans, err := s.askAndWait(ctx, "", "", snap.InterruptReason)
		if err != nil {
			return nil, err
		}
		answers["_graph"] = ans
	}
	revoked := s.processExpiredLeases(ctx)
	for _, n := range nodes {
		if t := s.tasks[n.TaskID]; t != nil && n.Status == model.NodeAwaitingVerification {
			v, err := s.verifyTask(ctx, t, n)
			if err != nil {
				return nil, err
			}
			verdicts[t.ID] = v
		}
	}
	for _, n := range nodes {
		if t := s.tasks[n.TaskID]; t != nil && n.Status == model.NodeLeaseRequested {
			if t.Status == domain.TaskLeased && strings.HasPrefix(n.Outcome, model.HarnessOutcomePrefix) {
				// the node already ran a harness session under the current token (paused: runner lost / drained /
				// approval; escalated then answered): retire that token (task → recovering) so the re-run or resume
				// gets a NEW, larger token — the harness and the graph both refuse a non-increasing token
				if err := s.recoverTask(ctx, t, "revoked"); err != nil {
					return nil, err
				}
			}
			l, why, err := s.grantLease(ctx, t)
			if err != nil {
				return nil, err
			}
			if why != "" {
				denied[t.ID] = why
			} else {
				leases[t.ID] = l
			}
		}
	}
	out := map[string]any{"leases": leases, "denied": denied, "verdicts": verdicts, "answers": answers}
	if len(revoked) > 0 {
		out["revoked"] = revoked
	}
	return out, nil
}

func rank(order map[string]int, id string) int {
	if r, ok := order[id]; ok {
		return r
	}
	return 1 << 30
}

// grantLease is the lease/fencing helper: frontier + ownership check, then WorkService.ClaimTask. Holder is the
// graph thread, so the harness invoked by the graph acts under the orchestrator-issued token.
func (s *lifecycle) grantLease(ctx workflow.Context, t *domain.TaskState) (map[string]any, string, error) {
	if ok, why := domain.CanLease(s.plan, s.tasks, t.ID); !ok {
		return nil, why, nil
	}
	if s.delegV >= versionDelegation {
		if why := s.delegatedPathConflict(t); why != "" {
			return nil, why, nil
		}
	}
	if t.Status == domain.TaskLeased && t.FencingToken > 0 {
		return map[string]any{"task_id": t.PlatformID, "fencing_token": t.FencingToken, "expires_at": t.LeaseExpiresAt}, "", nil
	}
	var l model.Lease
	if err := workflow.ExecuteActivity(platformCtx(ctx), a.ClaimTask, model.ClaimIn{TenantID: s.in.Scope.TenantID, TaskID: t.PlatformID, Holder: s.holder(), TTLSec: s.opt.LeaseTTLSeconds}).Get(ctx, &l); err != nil {
		return nil, "", err
	}
	if !l.Granted || l.FencingToken <= 0 {
		return nil, "lease not granted (held by another worker)", nil
	}
	if t.FencingToken > 0 && l.FencingToken <= t.FencingToken {
		return nil, fmt.Sprintf("fencing token must increase (%d ≤ %d)", l.FencingToken, t.FencingToken), nil
	}
	t.Status, t.FencingToken, t.LeaseExpiresAt = domain.TaskLeased, l.FencingToken, l.ExpiresAt
	s.emit(ctx, "task.lease_granted", map[string]any{"task_id": t.PlatformID, "fencing_token": l.FencingToken, "holder": s.holder()})
	return map[string]any{"task_id": t.PlatformID, "fencing_token": l.FencingToken, "expires_at": l.ExpiresAt}, "", nil
}

// taskGates: the gates task t must pass (versioned: read-only roles skip G2/G3 from wil-read-only-task-gates v1 on,
// and G4/GD as well from v2 on).
func (s *lifecycle) taskGates(ctx workflow.Context, t *domain.TaskState) []string {
	v := workflow.GetVersion(ctx, changeReadOnlyTaskGates, workflow.DefaultVersion, versionReadOnlyTaskGatesV3)
	pt, _ := s.plan.Task(t.ID)
	switch {
	case v >= versionReadOnlyTaskGatesV3:
		// the design-stage threat model (T-threat) is bound to G1 like the other design tasks (domain.PlanTaskGates)
		return domain.PlanTaskGates(s.tier, pt.Role, pt.ID)
	case v >= versionReadOnlyTaskGatesV2:
		return domain.ReadOnlyTaskGatesFor(s.tier, pt.Role)
	case v >= versionReadOnlyTaskGates:
		return domain.TaskGatesFor(s.tier, pt.Role)
	default:
		return domain.TaskGates(s.tier)
	}
}

func (s *lifecycle) holder() string { return model.GraphLeaseHolderPrefix + s.threadID }

// verifyTask is the ONLY path to `completed` (invariant 2): gates from the evidence service, independently
// re-checked (not_run/skipped/missing ≠ passed, invariant 3), then TransitionTask with the gate summary hash.
func (s *lifecycle) verifyTask(ctx workflow.Context, t *domain.TaskState, n model.GraphNode) (map[string]any, error) {
	if t.Status == domain.TaskCompleted {
		return map[string]any{"verdict": "passed", "gate_summary_hash": t.GateSummary}, nil
	}
	if t.Status != domain.TaskLeased || t.FencingToken <= 0 {
		return map[string]any{"verdict": "rejected", "reason": fmt.Sprintf("completion claim for %s without a live lease (status %s)", t.ID, t.Status)}, nil
	}
	if s.delegV >= versionDelegation {
		if open := s.openDelegationsOf(t.PlatformID); len(open) > 0 {
			// a parent is never verified before its delegated sub-tasks finished (completed / failed / cancelled)
			s.emit(ctx, "task.verification_deferred", map[string]any{"task_id": t.PlatformID, "open_delegations": open})
			return map[string]any{"verdict": "rejected", "reason": fmt.Sprintf("task %s has open delegated sub-tasks %v", t.ID, open)}, nil
		}
	}
	t.Status = domain.TaskVerifying
	var sum domain.GateSummary
	if err := workflow.ExecuteActivity(platformCtx(ctx), a.EvaluateGates, model.GatesIn{Scope: s.in.Scope, TaskID: t.PlatformID, WorkItemID: s.in.WorkItemID, Tier: s.tier, Gates: s.taskGates(ctx, t)}).Get(ctx, &sum); err != nil {
		return nil, err
	}
	ev := domain.EvaluateGates(sum)
	waiverComment := ""
	if !ev.Passed {
		resum, comment, err := s.docsProofWaiver(ctx, t, sum, ev)
		if err != nil {
			return nil, err
		}
		if resum != nil {
			sum, ev = *resum, domain.EvaluateGates(*resum)
		}
		waiverComment = comment
	}
	if ev.Passed {
		changes, err := s.designReview(ctx, t, sum, n.EvidenceIDs)
		if err != nil {
			return nil, err
		}
		if changes != "" {
			// design changes requested: a revised design (new harness session, new lease) — not a repair attempt
			t.LastFailure = changes
			if err := s.transitionTask(ctx, t, domain.TaskNeedsFix, "design_changes_requested", ""); err != nil {
				return nil, err
			}
			t.Status, t.FencingToken, t.LeaseExpiresAt = domain.TaskNeedsFix, 0, ""
			s.emit(ctx, "task.needs_fix", map[string]any{"task_id": t.PlatformID, "attempt": t.Attempt, "max_attempts": t.MaxAttempts, "failure": changes})
			return map[string]any{"verdict": "needs_fix", "attempt": t.Attempt, "guidance": changes, "failures": []string{changes}}, nil
		}
		// team supervisor (wil-team-supervisor): members its review marks needs_fix go back to THEIR repair loop
		reopen, err := s.teamReview(ctx, t, n)
		if err != nil || reopen != nil {
			return reopen, err
		}
	}
	if ev.Passed {
		if err := s.completeVerified(ctx, t, sum.SummaryHash); err != nil {
			return nil, err
		}
		t.Status, t.GateSummary, t.FencingToken, t.LeaseExpiresAt = domain.TaskCompleted, sum.SummaryHash, 0, ""
		s.emit(ctx, "task.completed", map[string]any{"task_id": t.PlatformID, "gate_summary_hash": sum.SummaryHash, "evidence_ids": n.EvidenceIDs})
		return map[string]any{"verdict": "passed", "gate_summary_hash": sum.SummaryHash}, nil
	}
	t.Attempt++
	t.LastFailure = ev.FailureSummary()
	if waiverComment != "" {
		t.LastFailure += "\nRequester (proof-level waiver refused): " + waiverComment
	}
	if err := s.transitionTask(ctx, t, domain.TaskNeedsFix, "gate_failed", ""); err != nil {
		return nil, err
	}
	// a repair is a new harness session under a NEW fencing token: the graph must request a fresh lease
	t.Status, t.FencingToken, t.LeaseExpiresAt = domain.TaskNeedsFix, 0, ""
	s.emit(ctx, "task.needs_fix", map[string]any{"task_id": t.PlatformID, "attempt": t.Attempt, "max_attempts": t.MaxAttempts, "failure": t.LastFailure})
	if s.canReplan() {
		for _, r := range sum.Results {
			if r.Status != domain.GatePassed && r.Status != domain.GateWaived && domain.IsSpecAttribution(strings.Join(r.Reasons, "; ")) {
				// a failing gate attributed to the spec/plan (e.g. contradictory acceptance criteria): repairing code
				// cannot pass it — re-plan instead (wil-replan)
				return nil, &replanRequest{trigger: "gate_spec_attribution", reason: fmt.Sprintf("task %s gate %s: %s", t.ID, r.Gate, strings.Join(r.Reasons, "; ")), taskID: t.ID}
			}
		}
	}
	if t.Attempt < t.MaxAttempts {
		return map[string]any{"verdict": "needs_fix", "attempt": t.Attempt, "failures": gateFailures(sum, ev)}, nil
	}
	// repair limit → escalated → human decides retry | cancel
	if err := s.transitionTask(ctx, t, domain.TaskEscalated, "repair_limit", ""); err != nil {
		return nil, err
	}
	t.Status = domain.TaskEscalated
	options := []string{"retry", "cancel"}
	if s.replanV >= versionReplan {
		options = s.escalationOptions("retry", "cancel")
	}
	inbox := s.escalate(ctx, t.PlatformID, fmt.Sprintf("gates still failing after %d repair attempt(s): %s", t.Attempt, t.LastFailure), map[string]any{
		"task_id": t.PlatformID, "attempts": t.Attempt, "failures": gateFailures(sum, ev), "options": options, "recommended": "retry",
	})
	p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "task escalation "+t.ID)
	if err != nil {
		return nil, err
	}
	if replanDecision(p) && s.canReplan() {
		// the escalated task is cancelled with the rest of the old plan by replan()
		return nil, &replanRequest{trigger: "human_replan", reason: fmt.Sprintf("task %s: gates still failing after %d repair attempt(s): %s", t.ID, t.Attempt, t.LastFailure), taskID: t.ID, by: p.Actor, guidance: p.Str("comment")}
	}
	switch p.Decision() {
	case "retry", "approved":
		if err := s.transitionTask(ctx, t, domain.TaskReady, "human_decision", ""); err != nil {
			return nil, err
		}
		t.MaxAttempts += domain.Profile(s.tier).RepairLoops
		if s.opt.RepairLoops > 0 {
			t.MaxAttempts = t.Attempt + s.opt.RepairLoops
		}
		t.Status = domain.TaskReady // mirror the platform (escalated → ready); the graph still gets a needs_fix verdict
		return map[string]any{"verdict": "needs_fix", "attempt": t.Attempt, "guidance": p.Str("comment"), "failures": gateFailures(sum, ev)}, nil
	default:
		if err := s.transitionTask(ctx, t, domain.TaskCancelled, "cancelled", ""); err != nil {
			return nil, err
		}
		t.Status = domain.TaskCancelled
		s.cancelReason = fmt.Sprintf("task %s cancelled by %s after escalation", t.ID, p.Actor)
		return nil, stop(model.StatusCancelled, "%s", s.cancelReason)
	}
}

func gateFailures(sum domain.GateSummary, ev domain.GateEvaluation) []map[string]any {
	bad := map[string]bool{}
	for _, g := range append(append([]string{}, ev.Failing...), ev.Missing...) {
		bad[g] = true
	}
	var out []map[string]any
	for _, r := range sum.Results {
		if bad[r.Gate] {
			out = append(out, map[string]any{"gate": r.Gate, "status": r.Status, "reasons": r.Reasons})
		}
	}
	for _, g := range ev.Missing {
		out = append(out, map[string]any{"gate": g, "status": "missing"})
	}
	return out
}

// askAndWait creates an inbox question for a graph interrupt and waits for the answer (timeout → escalate → expire).
func (s *lifecycle) askAndWait(ctx workflow.Context, taskID, platformID, text string) (map[string]any, error) {
	if text == "" {
		text = "The feature graph needs human input"
	}
	s.seq++
	q := model.Question{QuestionID: fmt.Sprintf("graph-%s-%d", taskID, s.seq), Text: text, Blocking: true, Dimension: "graph_interrupt"}
	if pt, ok := s.plan.Task(taskID); ok && pt.Title != "" {
		q.Rationale = fmt.Sprintf("The %s agent paused while working on task \"%s\" and needs this answer to continue.", pt.Role, pt.Title)
	}
	var asked []model.AskedQuestion
	if err := workflow.ExecuteActivity(platformCtx(ctx), a.AskQuestions, model.AskIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, TaskID: platformID, Questions: []model.Question{q}, SLAMinutes: domain.Profile(s.tier).InboxSLAMinutes}).Get(ctx, &asked); err != nil {
		return nil, err
	}
	open := s.registerQuestions(asked, taskID)
	target := platformID
	if target == "" {
		target = s.in.WorkItemID
	}
	if err := s.waitAnswers(ctx, open, target, "graph interrupt"); err != nil {
		return nil, err
	}
	return map[string]any{"answer": open[0].Answer, "by": open[0].By, "inbox_item_id": open[0].InboxItemID}, nil
}

// decideNeedsInput answers a needs_input node (wil-graph-inbox-items) with ONE human/autopilot decision:
//
//   - the harness already opened an Inbox item (escalation: retry | cancel; in-session approval: approve | reject) →
//     wait for the decision on THAT item — no second, option-less "graph interrupt" question;
//   - a graph gate approval (needs_human, input_kind=approval) → a real approval with the task's side-effect class;
//   - a harness escalation without an Inbox item (the harness could not open one) → an orchestrator escalation.
//
// A harness escalation answered "retry" counts against the task's repair budget; at the limit the orchestrator
// escalates once more (retry extends the budget, cancel stops, replan re-plans) instead of re-running forever.
func (s *lifecycle) decideNeedsInput(ctx workflow.Context, t *domain.TaskState, n model.GraphNode, question string) (map[string]any, error) {
	var (
		p     model.SignalPayload
		inbox string
		err   error
	)
	switch {
	case n.InboxItemID != "":
		inbox = n.InboxItemID
		s.openInbox = append(s.openInbox, inbox)
		p, err = s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "harness input "+t.ID)
	case n.InputKind == model.InputKindApproval:
		pt, _ := s.plan.Task(t.ID)
		se := pt.SideEffect
		if se == "" {
			se = "SE1"
		}
		inbox, err = s.requestApproval(ctx, "task:"+t.PlatformID, se, t.PlatformID, map[string]any{
			"task_id": t.PlatformID, "plan_task_id": t.ID, "role": pt.Role, "title": pt.Title, "reason": question, "tier": string(s.tier),
			"description": pt.Description,
		})
		if err != nil {
			return nil, err
		}
		p, err = s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "task approval "+t.ID)
	case n.InputKind == "":
		// an AI service that does not report the input kind yet (older graph): keep the question path
		return s.askAndWait(ctx, t.ID, t.PlatformID, question)
	default:
		inbox = s.escalate(ctx, t.PlatformID, question, map[string]any{"task_id": t.PlatformID, "options": []string{"retry", "cancel"}, "recommended": "retry"})
		if inbox == "" {
			return s.askAndWait(ctx, t.ID, t.PlatformID, question) // the Inbox refused the escalation: old path
		}
		p, err = s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "task escalation "+t.ID)
	}
	if err != nil {
		return nil, err
	}
	if replanDecision(p) && s.canReplan() {
		return nil, &replanRequest{trigger: "human_replan", reason: fmt.Sprintf("task %s: %s", t.ID, question), taskID: t.ID, by: p.Actor, guidance: p.Str("comment")}
	}
	decision := p.Decision()
	if decision == "" {
		decision = "retry" // a resolve without a recognised option keeps the task going (it never approves anything)
	}
	if n.InputKind == model.InputKindApproval && decision != "approved" {
		decision = "rejected"
	}
	ans := map[string]any{"answer": decision, "decision": decision, "comment": p.Str("comment"), "by": p.Actor, "inbox_item_id": inbox}
	if n.InputKind != model.InputKindEscalation || decision != "retry" {
		return ans, nil
	}
	// ---- harness escalation → retry: bounded by the task's repair budget
	t.Attempt++
	s.emit(ctx, "task.escalation_retry", map[string]any{"task_id": t.PlatformID, "attempt": t.Attempt, "max_attempts": t.MaxAttempts, "reason": question, "by": p.Actor})
	if t.Attempt < t.MaxAttempts {
		return ans, nil
	}
	reason := fmt.Sprintf("task %s escalated by the agent harness %d time(s) (repair limit %d): %s", t.ID, t.Attempt, t.MaxAttempts, question)
	limit := s.escalate(ctx, t.PlatformID, reason, map[string]any{"task_id": t.PlatformID, "attempts": t.Attempt, "options": s.escalationOptions("retry", "cancel"), "recommended": "cancel"})
	if limit == "" {
		return ans, nil
	}
	q, err := s.awaitDecision(ctx, model.SignalApprovalDecided, limit, "task repair limit "+t.ID)
	if err != nil {
		return nil, err
	}
	if replanDecision(q) && s.canReplan() {
		return nil, &replanRequest{trigger: "human_replan", reason: reason, taskID: t.ID, by: q.Actor, guidance: q.Str("comment")}
	}
	switch q.Decision() {
	case "retry", "approved":
		t.MaxAttempts += domain.Profile(s.tier).RepairLoops
		if s.opt.RepairLoops > 0 {
			t.MaxAttempts = t.Attempt + s.opt.RepairLoops
		}
		return map[string]any{"answer": "retry", "decision": "retry", "comment": q.Str("comment"), "by": q.Actor, "inbox_item_id": limit}, nil
	default:
		s.cancelReason = fmt.Sprintf("task %s cancelled by %s at the repair limit", t.ID, q.Actor)
		return nil, stop(model.StatusCancelled, "%s", s.cancelReason)
	}
}

// ---- lease bookkeeping -------------------------------------------------------------------------------------

func (s *lifecycle) renewals() []model.LeaseRenewal {
	var out []model.LeaseRenewal
	for _, id := range s.plan.TaskIDs() {
		t := s.tasks[id]
		// a task being verified still holds its lease until TransitionTask: its review may outlast the TTL (v2)
		held := t != nil && (t.Status == domain.TaskLeased || (t.Status == domain.TaskVerifying && s.renewV >= versionWaitLeaseRenewalV2))
		if held && t.FencingToken > 0 {
			out = append(out, model.LeaseRenewal{TaskID: t.PlatformID, Holder: s.holder(), FencingToken: t.FencingToken, TTLSec: s.opt.LeaseTTLSeconds})
		}
	}
	return out
}

// waitRenewals: the leases renewed while the workflow waits for a decision (wil-wait-lease-renewal) — every held lease
// except those of tasks that are themselves waiting for input (no session runs under them; they get a NEW token
// after the answer anyway), so a wait that only blocks the asking task adds no renewal history at all.
func (s *lifecycle) waitRenewals() []model.LeaseRenewal {
	var out []model.LeaseRenewal
	for _, r := range s.renewals() {
		if t := s.byPlatformID(r.TaskID); t != nil && s.waitingInput[t.ID] {
			continue
		}
		out = append(out, r)
	}
	return out
}

func (s *lifecycle) applyRenewals(ls []model.Lease) {
	for _, l := range ls {
		if t := s.byPlatformID(l.TaskID); t != nil && t.FencingToken == l.FencingToken {
			t.LeaseExpiresAt = l.ExpiresAt
		}
	}
}

func (s *lifecycle) byPlatformID(pid string) *domain.TaskState {
	for _, id := range s.plan.TaskIDs() {
		if t := s.tasks[id]; t != nil && t.PlatformID == pid {
			return t
		}
	}
	return nil
}

// recoverTask: Running → Recovering (lease expired / worker lost). The old token is dead; the next lease request
// gets a NEW, larger token (checked in grantLease).
func (s *lifecycle) recoverTask(ctx workflow.Context, t *domain.TaskState, reason string) error {
	if t.Status != domain.TaskLeased {
		return nil
	}
	if err := s.transitionTask(ctx, t, domain.TaskRecovering, reason, ""); err != nil {
		if !isStaleFencing(err) || workflow.GetVersion(ctx, changeLeaseRecoveryStale, workflow.DefaultVersion, versionLeaseRecoveryStale) < versionLeaseRecoveryStale {
			return err
		}
		workflow.GetLogger(ctx).Warn("lease already superseded; recovering locally", "task", t.ID, "error", err)
	}
	s.emit(ctx, "task.lease_expired", map[string]any{"task_id": t.PlatformID, "fencing_token": t.FencingToken})
	t.Status, t.LeaseExpiresAt = domain.TaskRecovering, ""
	// keep FencingToken as the floor for the next grant; mark it unusable by status
	return nil
}

// completeVerified: TransitionTask(completed) of a task whose gates (and design / team review) passed. A refusal with
// STALE_FENCING_TOKEN means its lease lapsed while it waited (wil-verify-lease-reclaim): the task re-claims a lease —
// a NEW, larger token — and completes with the same gate summary, instead of failing the whole work item.
func (s *lifecycle) completeVerified(ctx workflow.Context, t *domain.TaskState, gateHash string) error {
	err := s.transitionTask(ctx, t, domain.TaskCompleted, "gates_passed", gateHash)
	if err == nil || !isStaleFencing(err) || workflow.GetVersion(ctx, changeVerifyLeaseReclaim, workflow.DefaultVersion, versionVerifyLeaseReclaim) < versionVerifyLeaseReclaim {
		return err
	}
	var l model.Lease
	if cerr := workflow.ExecuteActivity(platformCtx(ctx), a.ClaimTask, model.ClaimIn{TenantID: s.in.Scope.TenantID, TaskID: t.PlatformID, Holder: s.holder(), TTLSec: s.opt.LeaseTTLSeconds}).Get(ctx, &l); cerr != nil {
		return err
	}
	if !l.Granted || l.FencingToken <= t.FencingToken {
		return err // another holder owns it now: a real conflict, not a lapsed lease
	}
	workflow.GetLogger(ctx).Warn("lease lapsed before completion; re-claimed", "task", t.ID, "old_token", t.FencingToken, "new_token", l.FencingToken)
	s.emit(ctx, "task.lease_reclaimed", map[string]any{"task_id": t.PlatformID, "old_fencing_token": t.FencingToken, "fencing_token": l.FencingToken})
	t.FencingToken, t.LeaseExpiresAt = l.FencingToken, l.ExpiresAt
	return s.transitionTask(ctx, t, domain.TaskCompleted, "gates_passed", gateHash)
}

// docsProofWaiver (wil-docs-proof-waiver): a document task blocked only by G3's proof level asks the requester to
// accept the documents at the level the documentation checks reach. Returns the re-evaluated gate summary when the
// waiver was approved, or the requester's comment when it was refused; (nil, "") when not applicable.
func (s *lifecycle) docsProofWaiver(ctx workflow.Context, t *domain.TaskState, sum domain.GateSummary, ev domain.GateEvaluation) (*domain.GateSummary, string, error) {
	pt, ok := s.plan.Task(t.ID)
	if !ok || !isDocumentTask(pt) || s.waiverAsked[t.ID] || !proofLevelShortfallOnly(sum, ev) {
		return nil, "", nil
	}
	if workflow.GetVersion(ctx, changeDocsProofWaiver, workflow.DefaultVersion, versionDocsProofWaiver) < versionDocsProofWaiver {
		return nil, "", nil
	}
	if s.waiverAsked == nil {
		s.waiverAsked = map[string]bool{}
	}
	s.waiverAsked[t.ID] = true
	var reasons []string
	for _, r := range sum.Results {
		if r.Gate == "G3" {
			reasons = append(reasons, r.Reasons...)
		}
	}
	pkg := s.stagePackage(5, map[string]any{
		"kind": "gate_waiver", "gate": "G3", "tier": string(s.tier), "task_id": t.PlatformID, "title": pt.Title, "acceptance_refs": pt.AcceptanceRefs,
		"summary": fmt.Sprintf("The documents of %q passed every automated documentation check, but a %s work item asks for a stronger proof "+
			"than a document check can give (tests). Approve to accept the documents at this level and continue to the documents review; "+
			"reject (with a comment) to send them back for changes.", pt.Title, s.tier),
		"reasons": reasons, "gate_summary_hash": sum.SummaryHash,
	})
	inbox, err := s.requestApproval(ctx, "waive:G3", "SE0", t.PlatformID, pkg)
	if err != nil {
		return nil, "", err
	}
	p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "G3 waiver "+t.ID)
	if err != nil {
		return nil, "", err
	}
	s.emit(ctx, "gate.waiver_decided", map[string]any{"task_id": t.PlatformID, "gate": "G3", "decision": p.Decision(), "by": p.Actor, "comment": p.Str("comment"), "inbox_item_id": inbox})
	if p.Decision() != "approved" {
		c := strings.TrimSpace(p.Str("comment"))
		if c == "" {
			c = "waiver refused"
		}
		return nil, c, nil
	}
	var again domain.GateSummary
	if err := workflow.ExecuteActivity(platformCtx(ctx), a.EvaluateGates, model.GatesIn{Scope: s.in.Scope, TaskID: t.PlatformID, WorkItemID: s.in.WorkItemID, Tier: s.tier, Gates: s.taskGates(ctx, t)}).Get(ctx, &again); err != nil {
		return nil, "", err
	}
	return &again, "", nil
}

// proofLevelShortfallOnly: the only gate not passing is G3, and every one of its reasons is an AC whose proof is merely
// below the tier's level (insufficient_proof) — no failed check, no unexamined AC.
func proofLevelShortfallOnly(sum domain.GateSummary, ev domain.GateEvaluation) bool {
	if len(ev.Missing) > 0 || len(ev.Failing) != 1 || ev.Failing[0] != "G3" {
		return false
	}
	seen := false
	for _, r := range sum.Results {
		if r.Gate != "G3" {
			continue
		}
		for _, x := range r.Reasons {
			switch {
			case strings.HasPrefix(x, "FAIL"):
				return false
			case strings.HasPrefix(x, "BLOCK"):
				if !strings.Contains(x, "insufficient_proof") {
					return false
				}
				seen = true
			}
		}
	}
	return seen
}

// maxGraphProcessRestarts bounds the graph runs lost to AI-service process restarts (wil-graph-process-restart).
const maxGraphProcessRestarts = 20

// isGraphProcessRestart: the run did not fail, the AI service lost it (process restart while a node ran; the graph
// resumes from its checkpoint). The runner reports it as "graph run stopped before completion (process restart?)".
func isGraphProcessRestart(snap model.GraphSnapshot) bool {
	return strings.Contains(snap.InterruptReason, "stopped before completion (process restart?)")
}

// isStaleFencing: the platform refused a write because the fencing token is not the current live lease token.
func isStaleFencing(err error) bool {
	var ae *temporal.ApplicationError
	return errors.As(err, &ae) && ae.Type() == "ERROR_CODE_STALE_FENCING_TOKEN"
}

// processExpiredLeases applies `lease_expired` signals from LeaseRecovery.
func (s *lifecycle) processExpiredLeases(ctx workflow.Context) map[string]any {
	if len(s.expired) == 0 {
		return nil
	}
	revoked := map[string]any{}
	for _, e := range s.expired {
		t := s.tasks[e.TaskID]
		if t == nil {
			t = s.byPlatformID(e.TaskID)
		}
		if t == nil || t.Status != domain.TaskLeased || t.FencingToken != e.FencingToken {
			continue // stale signal
		}
		if err := s.recoverTask(ctx, t, "lease_expired"); err != nil {
			workflow.GetLogger(ctx).Warn("lease recovery transition failed", "task", t.ID, "error", err)
			continue
		}
		revoked[t.ID] = "lease_expired"
	}
	s.expired = nil
	return revoked
}
