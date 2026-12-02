package loop

import (
	"context"
	"regexp"
	"strings"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/glob"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

// volatileArgs are vendor tool-input fields the model rewrites on every retry of the same action (Claude Code Bash:
// description / timeout / run_in_background). They are not part of what is approved.
var volatileArgs = map[string]bool{"description": true, "timeout": true, "run_in_background": true}

// NativeApprovalKey identifies a native tool call for Inbox approvals: the command for shells, the remaining
// (non-volatile) arguments otherwise — so an approval matches the agent's retry of the same command, and the
// post-turn audit of the stream's tool_use finds the approval the pre-tool hook used.
func NativeApprovalKey(capability string, args map[string]any) string {
	norm := map[string]any{"cap": capability}
	if cmd := strings.TrimSpace(CommandOf(args)); ShellCapabilities[capability] && cmd != "" {
		norm["command"] = cmd
	} else {
		a := map[string]any{}
		for k, v := range args {
			if !volatileArgs[k] {
				a[k] = v
			}
		}
		norm["args"] = a
	}
	return "native:" + canon.MustHash(norm)
}

// ensureProtected computes (once per session) the effective protected paths: the contract's protected globs
// restricted to files that exist at the task's base commit — creating package.json / tsconfig / pyproject in a
// greenfield repository is scaffolding, not tampering. The result is a list of root-anchored concrete paths
// ("/tsconfig.json"). Workspaces that cannot list tracked files (and listing errors) keep the globs (fail closed).
func (c *Controller) ensureProtected(ctx context.Context, s *Session) []string {
	s.mu.Lock()
	if s.protected != nil {
		p := s.protected
		s.mu.Unlock()
		return p
	}
	s.mu.Unlock()
	ct := s.Contract
	tl, ok := c.D.Workspace.(TrackedLister)
	if !ok || len(ct.ProtectedPaths) == 0 {
		return ct.ProtectedPaths
	}
	rev := strings.TrimSpace(ct.BaseCommit)
	if rev == "" || strings.ContainsAny(rev, ", ") {
		rev = "HEAD" // fan-in: the upstream heads were merged into the workspace HEAD before the agent started
	}
	files, err := tl.TrackedFiles(ctx, rev)
	if err != nil && rev != "HEAD" {
		files, err = tl.TrackedFiles(ctx, "HEAD")
	}
	if err != nil {
		c.D.Log.Warn("tracked files unavailable: protecting every protected glob", "err", err, "task", ct.TaskId)
		return ct.ProtectedPaths
	}
	out := []string{}
	for _, f := range files {
		if glob.MatchAny(f, ct.ProtectedPaths) {
			out = append(out, "/"+glob.NormalizePath(f))
		}
	}
	s.mu.Lock()
	s.protected = out
	s.mu.Unlock()
	return out
}

// armHookBudget sets how many acting (SE1+) native tool calls the pre-tool hook may allow in the coming turn.
func (c *Controller) armHookBudget(s *Session) {
	l := s.Budget.State.Limits.ToolCalls
	if !c.nativeTools() || l <= 0 {
		s.hookBudgetOn.Store(false)
		return
	}
	s.hookCallsLeft.Store(l - s.Budget.State.Usage.ToolCalls)
	s.hookBudgetOn.Store(true)
}

// observeCheck feeds a check outcome to the failing-check-streak breaker; a pass clears a pending trip.
func (c *Controller) observeCheck(s *Session, ok bool) {
	if trip := s.Br.ObserveCheck(ok); trip != nil {
		s.pendingTrip = trip.Reason
	} else if ok {
		s.pendingTrip = ""
	}
}

var (
	lostSessionRe  = regexp.MustCompile(`(?i)no conversation found|session .*not found|could not (?:find|resume) session`)
	transientCodes = map[string]bool{string(herr.RateLimited): true, string(herr.UpstreamTransient): true, string(herr.UpstreamBroken): true,
		string(herr.Timeout): true, string(herr.Busy): true}
)

// retryTransient handles executor errors of native CLIs that are not the agent's failure: a lost vendor session
// (sandbox re-provisioned: restart the CLI session with the brief) and transient upstream errors (rate limit, 5xx,
// crash), retried with backoff WITHOUT attribution and without consuming a repair attempt. true ⇒ handled.
func (c *Controller) retryTransient(ctx context.Context, s *Session, e *adapters.Event) (bool, error) {
	st := s.St
	if !c.nativeTools() || st.TransientRetries >= c.Cfg.TransientRetries {
		return false, nil
	}
	if s.H != nil && s.H.VendorSessionID != "" && lostSessionRe.MatchString(e.Message) {
		st.TransientRetries++
		s.H.VendorSessionID = "" // next turn starts a fresh CLI session (system prompt included)
		msg := "The previous agent CLI session could not be resumed (" + trunc(e.Message, 200) + "); this is a fresh session. " +
			"Your earlier changes are in the workspace: review them (git status / git diff) before continuing."
		if pkg, err := c.D.Svc.Context.Assemble(ctx, assembleReq(c, s)); err == nil {
			_, brief := c.renderContext(s.Contract, pkg, nil)
			msg += "\n\n" + brief
		}
		if s.lastInput.Message != "" {
			msg += "\n\n" + s.lastInput.Message
		}
		st.NextInput = adapters.TurnInput{Message: msg}
		_, err := s.J.Append(ctx, state.KRecoveryApplied, map[string]any{"kind": "vendor_session_restart", "reason": trunc(e.Message, 300), "retry": st.TransientRetries})
		return true, err
	}
	if !e.Retryable || !transientCodes[e.Code] {
		return false, nil
	}
	st.TransientRetries++
	wait := c.Cfg.TransientBackoff << (st.TransientRetries - 1)
	if wait > time.Minute {
		wait = time.Minute
	}
	if _, err := s.J.Append(ctx, state.KRecoveryApplied, map[string]any{"kind": "transient_retry", "code": e.Code, "message": trunc(e.Message, 300),
		"retry": st.TransientRetries, "backoff_ms": wait.Milliseconds()}); err != nil {
		return true, err
	}
	if wait > 0 {
		select {
		case <-ctx.Done():
			return false, nil
		case <-time.After(wait):
		}
	}
	msg := "Your previous turn was interrupted by a transient upstream error (" + e.Code + "). Continue the task where you left off."
	if s.lastInput.Message != "" {
		msg += "\n\nThe interrupted instruction was:\n" + s.lastInput.Message
	}
	st.NextInput = adapters.TurnInput{Message: msg}
	return true, nil
}

func assembleReq(c *Controller, s *Session) *aiv1.AssembleRequest {
	ct := s.Contract
	return &aiv1.AssembleRequest{Contract: ct, Profile: ct.ContextProfile, TokenBudget: c.contextTokens(), InstructionDelivery: c.D.Executor.Capabilities().InstructionDelivery}
}

func trunc(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}
