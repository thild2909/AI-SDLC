package loop

import (
	"context"
	"encoding/json"
	"sort"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
)

// Working memory (Memory Engine MemoryService.CheckpointWorking / RestoreWorking / EndWorking): before the agent's
// context is reset (compaction) the harness checkpoints the task's working state — goal, turn, routing, check
// results, recent tool outcomes, open delegations, last failure — and restores it right after, handing it back as a
// framed context block with the next input; EndWorking at task end. Best effort: failures are logged, never fatal.

// KWorkingMemory is the journal kind of working-memory checkpoints / restores.
const KWorkingMemory = "memory.working"

func (c *Controller) workingMemory() clients.WorkingMemory {
	if c.D.Svc == nil || c.D.Svc.Memory == nil {
		return nil
	}
	wm, _ := c.D.Svc.Memory.(clients.WorkingMemory)
	return wm
}

func (c *Controller) workingState(s *Session) map[string]any {
	st := s.St
	tools := []any{}
	for _, t := range st.RecentTools {
		tools = append(tools, map[string]any{"call_id": t.CallID, "capability": t.Capability, "failed": t.Failed, "turn": t.Turn, "output": trunc(t.Output, 400)})
	}
	if len(tools) > 8 {
		tools = tools[len(tools)-8:]
	}
	checks := map[string]any{}
	ids := make([]string, 0, len(st.Checks))
	for id := range st.Checks {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		b, _ := json.Marshal(st.Checks[id])
		var v any
		_ = json.Unmarshal(b, &v)
		checks[id] = v
	}
	open := []any{}
	for _, d := range st.Delegations {
		if d.Open() {
			open = append(open, map[string]any{"delegation_id": d.DelegationID, "role": d.Role, "goal": trunc(d.Goal, 200)})
		}
	}
	out := map[string]any{"goal": s.Contract.Goal, "turn": st.Turn, "attempt": st.Attempt, "model": st.Routing.Model, "checks": checks,
		"recent_tools": tools, "open_delegations": open, "touched_paths": append([]string{}, st.TouchedPaths...)}
	if n := len(st.Attributions); n > 0 {
		a := st.Attributions[n-1]
		out["last_failure"] = map[string]any{"class": a.Class, "root_cause": a.RootCause}
	}
	return out
}

func (c *Controller) checkpointWorking(ctx context.Context, s *Session, label string) {
	wm := c.workingMemory()
	if wm == nil {
		return
	}
	cp, err := wm.CheckpointWorking(ctx, &aiv1.WorkingCheckpointRequest{Scope: s.Contract.Scope, TaskId: s.Contract.TaskId, State: toStruct(c.workingState(s)), Label: label})
	if err != nil {
		c.D.Log.Warn("working memory checkpoint failed", "err", err)
		return
	}
	_, _ = s.J.Append(ctx, KWorkingMemory, map[string]any{"op": "checkpoint", "label": label, "seq": cp.GetSeq(), "memory_id": cp.GetMemoryId()})
}

// restoreWorking returns the latest working state rendered as a framed context block ("" when none).
func (c *Controller) restoreWorking(ctx context.Context, s *Session) string {
	wm := c.workingMemory()
	if wm == nil {
		return ""
	}
	cp, err := wm.RestoreWorking(ctx, &aiv1.WorkingRestoreRequest{Scope: s.Contract.Scope, TaskId: s.Contract.TaskId})
	if err != nil || !cp.GetFound() || cp.GetState() == nil {
		if err != nil {
			c.D.Log.Warn("working memory restore failed", "err", err)
		}
		return ""
	}
	_, _ = s.J.Append(ctx, KWorkingMemory, map[string]any{"op": "restore", "seq": cp.GetSeq(), "source": cp.GetSource()})
	b, _ := json.MarshalIndent(cp.GetState().AsMap(), "", " ")
	return "<msn:context name=\"working_memory\" framing=\"harness\">\nYour context was compacted. Your working state before it:\n" + string(b) + "\n</msn:context>"
}

func (c *Controller) endWorking(ctx context.Context, s *Session) {
	if wm := c.workingMemory(); wm != nil {
		if _, err := wm.EndWorking(ctx, &aiv1.WorkingRestoreRequest{Scope: s.Contract.Scope, TaskId: s.Contract.TaskId}); err != nil {
			c.D.Log.Warn("working memory end failed", "err", err)
		}
	}
}
