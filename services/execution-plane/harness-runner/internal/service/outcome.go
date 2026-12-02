package service

import (
	"context"
	"strings"

	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/structpb"
)

// BenchTenant is the benchmark tenant: the only tenant allowed to carry Loop C candidate overlays by default.
const BenchTenant = "msn-bench"

// Bounds of the journal-derived trial record on TaskOutcome (it is persisted and sent over gRPC; the full read model
// stays available through HarnessAdminService.GetSession).
const (
	maxOutcomeToolCalls = 1000
	maxOutcomeFiles     = 2000
)

// overlayAllowed: candidate overlays only on allowed tenants (default the benchmark tenant) — no learning from
// multi-tenant runs.
func (s *Service) overlayAllowed(tenant string) bool {
	allowed := s.O.CandidateOverlayTenants
	if allowed == nil {
		allowed = []string{BenchTenant}
	}
	for _, t := range allowed {
		if t == "*" || t == tenant {
			return true
		}
	}
	return false
}

// enrichOutcome fills the journal-derived trial record of a finished session: every tool call (journal order), the
// harness-executed checks, the accepted completion's file changes and the applied candidate overlay. Best effort: an
// unreadable journal leaves the fields empty (graders then fall back to GetSession / not_run, never a pass).
func (s *Service) enrichOutcome(ctx context.Context, r *rec, out *harnessv1.TaskOutcome) {
	if out == nil {
		return
	}
	r.mu.Lock()
	ov, sess, tenant, task, id := r.overlay, r.session, r.tenant, r.task, r.id
	r.mu.Unlock()
	if ov == nil && sess != nil && sess.St != nil {
		ov = sess.St.Overlay // resumed sessions keep the overlay in their loop state
	}
	if ov != nil {
		out.CandidateOverlay = overlayPB(ov)
	}
	all, err := s.Store.ReadJournal(ctx, tenant, task, 0)
	if err != nil {
		s.Log.Warn("outcome: journal not readable", "session", id, "err", err)
		return
	}
	runs := runsOfSession(all, id)
	if sess != nil && sess.St != nil && sess.St.AgentRunID != "" {
		runs[sess.St.AgentRunID] = true
	}
	var mine []state.JournalEntry
	for _, e := range all {
		if runs[e.AgentRunID] {
			mine = append(mine, e)
		}
	}
	if len(mine) == 0 {
		return
	}
	tools := map[string]state.ToolInvocation{}
	for run := range runs {
		inv, err := s.Store.ListToolInvocations(ctx, tenant, run)
		if err != nil {
			s.Log.Warn("outcome: tool invocations not readable", "session", id, "err", err)
			continue
		}
		for _, t := range inv {
			tools[strings.TrimPrefix(t.ToolCallID, run+":")] = t
		}
	}
	tl := buildTimeline(mine, tools)
	out.ToolCalls, out.Checks = nil, nil
	for _, st := range tl.steps {
		for _, tc := range st.ToolCalls {
			if len(out.ToolCalls) < maxOutcomeToolCalls {
				out.ToolCalls = append(out.ToolCalls, tc)
			}
			if c := checkResult(tc); c != nil {
				out.Checks = append(out.Checks, c)
			}
		}
	}
	out.ChangedFiles = fileChanges(mine)
}

func overlayPB(o *loop.CandidateOverlay) *harnessv1.CandidateOverlay {
	pb := &harnessv1.CandidateOverlay{CandidateId: o.CandidateID, Kind: o.Kind, Target: o.Target}
	if p, err := structpb.NewStruct(o.Payload); err == nil {
		pb.Payload = p
	}
	return pb
}

// checkResult: a check.run / test.run tool call as a CheckResult (nil for other capabilities). The exit code comes
// from the tool result (top level or its items); unknown stays unset.
func checkResult(tc *harnessv1.ToolCallStep) *harnessv1.CheckResult {
	if tc.GetCapability() != "check.run" && tc.GetCapability() != "test.run" {
		return nil
	}
	args := tc.GetArgs().AsMap()
	cmd := astr(args["command"])
	if argv, ok := args["argv"].([]any); ok && cmd == "" {
		parts := make([]string, 0, len(argv))
		for _, a := range argv {
			parts = append(parts, astr(a))
		}
		cmd = strings.Join(parts, " ")
	}
	c := &harnessv1.CheckResult{CheckId: astr(args["check_id"]), Command: cmd, CallId: tc.GetCallId(), Status: tc.GetStatus(), DurationMs: tc.GetDurationMs()}
	res := tc.GetResult().AsMap()
	cands := []map[string]any{res}
	if items, ok := res["items"].([]any); ok {
		for _, it := range items {
			if m, ok := it.(map[string]any); ok {
				cands = append(cands, m)
			}
		}
	}
	for _, m := range cands {
		if v, ok := m["exit_code"]; ok {
			if f, ok := v.(float64); ok {
				c.ExitCode = proto.Int32(int32(f))
			}
			c.TimedOut, _ = m["timed_out"].(bool)
			break
		}
	}
	return c
}

// fileChanges: the LAST workspace.changes journal entry (accepted completion) as FileChange (git name-status letters).
func fileChanges(entries []state.JournalEntry) []*harnessv1.FileChange {
	var last map[string]any
	for _, e := range entries {
		if e.Kind == loop.KWorkspaceChanges {
			last = e.Map()
		}
	}
	files, _ := last["files"].([]any)
	var out []*harnessv1.FileChange
	for _, f := range files {
		m, ok := f.(map[string]any)
		if !ok || astr(m["path"]) == "" || len(out) >= maxOutcomeFiles {
			continue
		}
		out = append(out, &harnessv1.FileChange{Status: nameStatus(astr(m["status"])), Path: astr(m["path"]),
			Additions: int32(num(m["additions"])), Deletions: int32(num(m["deletions"]))})
	}
	return out
}

func nameStatus(s string) string {
	switch s {
	case "added", "A":
		return "A"
	case "deleted", "D":
		return "D"
	case "renamed", "R":
		return "R"
	}
	return "M"
}
