package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

// One context path (docs/06 §5.3, docs/07 §7): memories, similar past failures and tool results reach the agent ONLY
// through the Context Engine — its memory slot (memory + failures sources: token-budgeted, deduplicated, neutralized
// and trust-framed as data) and its tools slot (recent results verbatim, cold ones digested). The harness never
// renders memory items itself; it journals which memories the engine put in front of the agent.

const (
	// maxRecentTools bounds the tool results kept in loop state for context rebuilds.
	maxRecentTools = 24
	// maxRecentToolOutput bounds one result's output (bytes) kept for the engine (the full output is in the journal).
	maxRecentToolOutput = 4000
	// legacyContextTokens is the budget when no context window is known for the model or the adapter.
	legacyContextTokens = 60000
)

// RecentTool is one tool result kept for context rebuilds (sent as AssembleRequest.tool_results).
type RecentTool struct {
	CallID     string `json:"call_id"`
	Capability string `json:"capability"`
	Output     string `json:"output,omitempty"`
	Turn       int    `json:"turn"`
	Failed     bool   `json:"failed,omitempty"`
}

// noteRecentTool appends a tool result to the bounded ring.
func (st *LoopState) noteRecentTool(callID, capability string, failed bool, output any, turn int) {
	out := ""
	switch v := output.(type) {
	case nil:
	case string:
		out = v
	default:
		if b, err := json.Marshal(v); err == nil {
			out = string(b)
		}
	}
	if len(out) > maxRecentToolOutput {
		out = out[:maxRecentToolOutput] + "…[truncated; full output in the journal]"
	}
	st.RecentTools = append(st.RecentTools, RecentTool{CallID: callID, Capability: capability, Output: out, Turn: turn, Failed: failed})
	if n := len(st.RecentTools); n > maxRecentTools {
		st.RecentTools = append([]RecentTool{}, st.RecentTools[n-maxRecentTools:]...)
	}
}

// currentTurn is the index of the turn being processed.
func (s *Session) currentTurn() int {
	if s.St.PendingTurn != nil {
		return s.St.PendingTurn.TurnIndex
	}
	return s.St.Turn
}

func toolResultOutput(r adapters.ToolResult) any {
	if r.Output != nil {
		return r.Output
	}
	return r.Message
}

// contextToolResults converts the ring (plus extra synthetic results) for the Context Engine.
func contextToolResults(st *LoopState, extra ...RecentTool) []*aiv1.ContextToolResult {
	var out []*aiv1.ContextToolResult
	for _, t := range append(append([]RecentTool{}, st.RecentTools...), extra...) {
		out = append(out, &aiv1.ContextToolResult{CallId: t.CallID, Capability: t.Capability, Output: t.Output, Turn: int32(t.Turn), Failed: t.Failed})
	}
	return out
}

// ContextBudget derives the context-package token budget from the model's context window: (window − reserve) ×
// share. The reserve keeps room for the model's output and the turn transcript (default max(16k, window/8)); the share
// is the part of the remaining window the assembled package may use (default 0.35 — the rest is the conversation the
// agent builds up). Unknown window ⇒ the legacy fixed budget.
func ContextBudget(window, reserve int, share float64) int32 {
	if window <= 0 {
		return legacyContextTokens
	}
	if reserve <= 0 {
		reserve = max(16000, window/8)
	}
	if share <= 0 || share > 1 {
		share = 0.35
	}
	b := int(math.Round(float64(window-reserve) * share))
	return int32(max(b, 4000))
}

// windowOf is the usable context window of model under this adapter: the router's per-model window (Model Gateway
// catalog / defaults), capped by the adapter's declared MaxContextTokens.
func (c *Controller) windowOf(model string) int {
	w := 0
	if c.D.Router != nil {
		w = c.D.Router.ContextWindow(model)
	}
	if c.D.Executor != nil {
		if mc := c.D.Executor.Capabilities().MaxContextTokens; mc > 0 && (w == 0 || mc < w) {
			w = mc
		}
	}
	return w
}

// contextTokens is the Assemble budget for model (Config.ContextTokens overrides).
func (c *Controller) contextTokens(model string) int32 {
	if c.Cfg.ContextTokens > 0 {
		return c.Cfg.ContextTokens
	}
	return ContextBudget(c.windowOf(model), c.Cfg.ContextReserveTokens, c.Cfg.ContextShare)
}

// assembleFor builds the standard Assemble request of a session (current model budget + recent tool results).
func (c *Controller) assembleFor(s *Session, extra ...RecentTool) *aiv1.AssembleRequest {
	ct := s.Contract
	return &aiv1.AssembleRequest{Contract: ct, Profile: ct.ContextProfile, TokenBudget: c.contextTokens(s.St.Routing.Model),
		InstructionDelivery: c.D.Executor.Capabilities().InstructionDelivery, ToolResults: contextToolResults(s.St, extra...), CurrentTurn: int32(s.St.Turn)}
}

// memoryRefs are the memory ids the engine put in the package (memory slot source refs mem://<id>).
func memoryRefs(pkg *aiv1.ContextPackage) []string {
	ids := []string{}
	for _, sl := range pkg.GetSlots() {
		for _, r := range sl.GetSourceRefs() {
			if id, ok := strings.CutPrefix(r, "mem://"); ok && id != "*" {
				ids = append(ids, id)
			}
		}
	}
	return ids
}

// journalMemory records which memories the Context Engine injected (audit: what the agent was shown, and from where).
func (c *Controller) journalMemory(ctx context.Context, j *state.Journal, at string, pkg *aiv1.ContextPackage, profile string) error {
	_, err := j.Append(ctx, state.KMemoryRetrieved, map[string]any{"at": at, "via": "context_engine", "memory_ids": memoryRefs(pkg),
		"profile": profile, "context_package": pkg.GetPackageId(), "context_digest": pkg.GetDigest()})
	return err
}

// failureContext asks the Context Engine for the memory (incl. similar past failures) and tool-result slots after a
// failure: the failing error is sent as a failed tool result so the engine's failures source and tool digest see it.
// Returns the rendered slots (framed as the engine framed them) or "".
// The failure signature is the memory query (AssembleRequest.memory_query): the engine's memory recall is keyed on
// the error, not on the task goal, so similar past failures / anti-patterns are retrieved.
func (c *Controller) failureContext(ctx context.Context, s *Session, f failure) string {
	if c.D.Svc.Context == nil || f.err == nil {
		return ""
	}
	sig := f.err.Code + ": " + f.err.Message
	req := c.assembleFor(s, RecentTool{CallID: fmt.Sprintf("failure-%d", s.St.Attempt), Capability: "harness.failure", Output: trunc(sig, maxRecentToolOutput), Turn: s.St.Turn, Failed: true})
	req.TokenBudget = max(req.TokenBudget/4, 2000)
	req.MemoryQuery = failureMemoryQuery(sig)
	pkg, err := c.assemble(ctx, s, req)
	if err != nil {
		c.D.Log.Warn("failure context assembly failed (repair feedback without memory)", "err", err, "task", s.Contract.TaskId)
		_, _ = s.J.Append(ctx, state.KMemoryRetrieved, map[string]any{"at": "error", "via": "context_engine", "error": err.Error()})
		return ""
	}
	_ = c.journalMemory(ctx, s.J, "error", pkg, s.Contract.MemoryProfile)
	var b strings.Builder
	for _, sl := range pkg.Slots {
		if sl.Name != "memory" && sl.Name != "tools" && sl.Name != "failures" {
			continue
		}
		fmt.Fprintf(&b, "<msn:context name=%q framing=%q>\n%s\n</msn:context>\n", sl.Name, sl.Framing, sl.Content)
	}
	return strings.TrimSpace(b.String())
}

// maxMemoryQuery bounds the failure signature used as the memory query (the AI service caps it at 2000 chars).
const maxMemoryQuery = 1000

// failureMemoryQuery is the memory retrieval query of a failure: its signature, whitespace-collapsed and bounded.
func failureMemoryQuery(sig string) string {
	return trunc(strings.Join(strings.Fields(sig), " "), maxMemoryQuery)
}
