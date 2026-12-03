package workflows

import (
	"fmt"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
)

// Preview gate (wil-preview-gate, SDLC stage 5). Before the requester reviews the development result, the integrated
// result must BUILD AND RUN: the platform's preview runner installs, builds and starts it in a sandbox (the same
// preview the console's Preview button opens in a new tab). A failed build / start goes back to the agents with the
// runner's error and log tail (a re-plan at stage 5, like a change request, without spending the failure budget);
// after maxPreviewFixes rounds in a row the requester decides (fix again | continue without a running preview |
// cancel). Work that builds no code (documents, designs) and platforms without a runner are not gated.
const (
	changePreviewGate  = "wil-preview-gate"
	changeStageOrder   = "wil-stage-order"
	versionPreviewGate = workflow.Version(1)

	maxPreviewFixes = 3
	previewTimeout  = 25 * time.Minute // runner build timeout (20 min) + start
)

func previewCtx(ctx workflow.Context) workflow.Context {
	return workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout: previewTimeout + 5*time.Minute, HeartbeatTimeout: time.Minute,
		RetryPolicy: &temporal.RetryPolicy{InitialInterval: 10 * time.Second, BackoffCoefficient: 2, MaximumInterval: time.Minute, MaximumAttempts: 3},
	})
}

// previewGate: nil ⇒ go on to the development review; a replan request ⇒ the agents fix the build first.
func (s *lifecycle) previewGate(ctx workflow.Context) (*replanRequest, error) {
	if workflow.GetVersion(ctx, changePreviewGate, workflow.DefaultVersion, versionPreviewGate) < versionPreviewGate {
		return nil, nil
	}
	s.preview = nil
	p := s.published
	if p == nil || !p.Published || p.HeadCommit == "" || !s.plan.BuildsCode() {
		return nil, nil
	}
	s.emit(ctx, "work_item.preview_building", map[string]any{"head_commit": p.HeadCommit})
	var out model.ResultPreviewOut
	err := workflow.ExecuteActivity(previewCtx(ctx), a.AwaitResultPreview, model.ResultPreviewIn{Scope: s.in.Scope, WorkItemID: s.in.WorkItemID, HeadCommit: p.HeadCommit, Timeout: previewTimeout}).Get(ctx, &out)
	if err != nil {
		// the preview infrastructure itself failed (runner / platform unreachable): never block the work on it
		s.emit(ctx, "work_item.preview_skipped", map[string]any{"reason": "preview unavailable: " + err.Error(), "head_commit": p.HeadCommit})
		return nil, nil
	}
	s.preview = &out
	switch {
	case !out.Configured || (!out.CanRun && !out.Pending) || (out.Pending && out.TimedOut):
		s.emit(ctx, "work_item.preview_skipped", map[string]any{"reason": out.Reason, "head_commit": p.HeadCommit})
		return nil, nil
	case out.Status == "ready":
		s.previewFixes = 0
		s.emit(ctx, "work_item.preview_ready", map[string]any{"preview_id": out.PreviewID, "url": out.URL, "framework": out.Framework, "change_set_id": out.ChangeSetID, "head_commit": out.Commit})
		return nil, nil
	}
	reason := previewFailure(out)
	s.emit(ctx, "work_item.preview_failed", map[string]any{"preview_id": out.PreviewID, "error": reason, "head_commit": p.HeadCommit, "round": s.previewFixes + 1, "logs": tail(out.Logs, 4000)})
	if s.previewFixes < maxPreviewFixes {
		s.previewFixes++
		return previewFix(reason, out, s.previewFixes, "system:preview-gate"), nil
	}
	// the agents could not make it run: the requester decides
	inbox := s.escalate(ctx, s.in.WorkItemID, fmt.Sprintf("the result still does not build and run after %d automatic fixes: %s", maxPreviewFixes, reason), map[string]any{
		"options": []string{"fix", "continue", "cancel"}, "recommended": "fix", "stage": 5, "kind": "preview_failed",
		"error": reason, "logs": tail(out.Logs, 4000), "head_commit": p.HeadCommit, "preview_id": out.PreviewID,
		"help": "fix: the agents try again (add your hints as a comment) · continue: review the result without a running preview · cancel: stop the work item",
	})
	if inbox == "" {
		return nil, stop(model.StatusFailed, "the result does not build and run (%s) and the escalation could not be created", reason)
	}
	d, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "preview build")
	if err != nil {
		return nil, err
	}
	choice := strings.ToLower(strings.TrimSpace(d.Str("decision")))
	if choice == "" || d.Decision() == "approved" {
		choice = d.Decision() // approved (the recommended option) ⇒ fix
	}
	switch choice {
	case "continue":
		s.emit(ctx, "work_item.preview_waived", map[string]any{"by": d.Actor, "error": reason})
		return nil, nil
	case "fix", "retry", "approve", "approved":
		s.previewFixes = 1
		rp := previewFix(reason, out, s.previewFixes, d.Actor)
		if c := strings.TrimSpace(d.Str("comment")); c != "" {
			rp.guidance += "\nRequester's hints: " + c
		}
		return rp, nil
	default:
		return nil, stop(model.StatusCancelled, "the result does not build and run (%s); %s chose %q", reason, d.Actor, choice)
	}
}

func previewFailure(out model.ResultPreviewOut) string {
	switch {
	case out.TimedOut:
		return fmt.Sprintf("the app did not build and start within %d minutes (last status %q)", int(previewTimeout.Minutes()), out.Status)
	case out.Error != "":
		return out.Error
	default:
		return "the preview failed"
	}
}

// previewFix: a stage-5 re-plan whose guidance is the runner's verdict — what failed and the log tail.
func previewFix(reason string, out model.ResultPreviewOut, round int, by string) *replanRequest {
	g := "The integrated result does not build and run in the preview sandbox (automatic fix round " + fmt.Sprint(round) + "/" + fmt.Sprint(maxPreviewFixes) + "): " + reason + ".\n" +
		"Fix the code so the app installs, builds and starts unattended: a package.json with build and start scripts (the app must listen on port 3000, " +
		"or on the port given in .msn/preview.json), or a .msn/preview.json {\"install\",\"build\",\"start\",\"port\"} / {\"static\":\"dist\"} for other stacks. " +
		"No external database or service is available in the preview: use SQLite or in-memory data with seed data. Only the npm / PyPI registries are reachable."
	if l := tail(out.Logs, 3000); l != "" {
		g += "\nLast log lines:\n" + l
	}
	return &replanRequest{trigger: "preview_build_failed", reason: "the result does not build and run: " + reason, by: by, guidance: g, stage: 5}
}

func tail(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return "…" + s[len(s)-n:]
}
