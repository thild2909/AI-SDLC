package adapters

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"sync"
)

// ModelPrice is USD per 1M tokens (Codex does not report cost).
type ModelPrice struct {
	InputPer1M       float64
	CachedInputPer1M float64
	OutputPer1M      float64
}

// CodexStreamState accumulates per-turn parser state.
type CodexStreamState struct {
	ThreadID       string
	Model          string
	Prices         map[string]ModelPrice
	IgnoredLines   int
	InvalidMarkers int
	UnpricedModel  bool
	Ended          bool
	startedItems   map[string]bool
}

// NewCodexStreamState creates a parser state.
func NewCodexStreamState(model string, prices map[string]ModelPrice) *CodexStreamState {
	return &CodexStreamState{Model: model, Prices: prices, startedItems: map[string]bool{}}
}

var (
	cxTransient = regexp.MustCompile(`(?i)reconnecting|stream disconnected|timeout|timed out|overloaded|\b5\d\d\b`)
	cxRate      = regexp.MustCompile(`(?i)rate.?limit|\b429\b|usage limit`)
	cxLogin     = regexp.MustCompile(`(?i)not logged in|login|\b401\b|unauthorized`)
	cxContext   = regexp.MustCompile(`(?i)context window|too long|max tokens`)
)

// CodexErrorCode classifies a codex error message. Rate limits win over transient transport words.
func CodexErrorCode(msg string) string {
	switch {
	case cxRate.MatchString(msg):
		return "RATE_LIMITED"
	case cxTransient.MatchString(msg):
		return "UPSTREAM_TRANSIENT"
	case cxLogin.MatchString(msg):
		return "NEED_LOGIN"
	case cxContext.MatchString(msg):
		return "BUDGET_EXHAUSTED"
	}
	return "UPSTREAM_BROKEN"
}

func (st *CodexStreamState) usd(in, cached, out float64) float64 {
	p, ok := st.Prices[st.Model]
	if !ok {
		st.UnpricedModel = true
		return 0
	}
	ci := p.CachedInputPer1M
	if ci == 0 {
		ci = p.InputPer1M
	}
	fresh := in - cached
	if fresh < 0 {
		fresh = 0
	}
	return (fresh*p.InputPer1M + cached*ci + out*p.OutputPer1M) / 1_000_000
}

func str(v any) string { s, _ := v.(string); return s }

func codexRequest(item map[string]any) *Event {
	id := str(item["id"])
	if id == "" {
		return nil
	}
	switch item["type"] {
	case "command_execution":
		return &Event{Type: EvToolCallRequest, CallID: id, Capability: "shell.exec", Args: map[string]any{"command": str(item["command"])}}
	case "mcp_tool_call":
		args, _ := item["arguments"].(map[string]any)
		if args == nil {
			args = map[string]any{}
		}
		srv, tool := str(item["server"]), str(item["tool"])
		if srv == "" {
			srv = "unknown"
		}
		if tool == "" {
			tool = "unknown"
		}
		return &Event{Type: EvToolCallRequest, CallID: id, Capability: "mcp." + srv + "." + tool, Args: args}
	case "web_search":
		return &Event{Type: EvToolCallRequest, CallID: id, Capability: "web.search", Args: map[string]any{"query": str(item["query"])}}
	}
	return nil
}

// ParseCodexEventLine normalizes one `codex exec --json` line.
func ParseCodexEventLine(line string, st *CodexStreamState) []Event {
	line = strings.TrimSpace(line)
	if line == "" {
		return nil
	}
	var msg map[string]any
	if err := json.Unmarshal([]byte(line), &msg); err != nil {
		st.IgnoredLines++
		return nil
	}
	typ := str(msg["type"])
	if typ == "" {
		st.IgnoredLines++
		return nil
	}
	var out []Event
	switch typ {
	case "thread.started":
		if t := str(msg["thread_id"]); t != "" {
			st.ThreadID = t
		}
	case "turn.started", "item.updated":
	case "item.started":
		item, _ := msg["item"].(map[string]any)
		if item == nil {
			st.IgnoredLines++
			return nil
		}
		if r := codexRequest(item); r != nil {
			out = append(out, *r)
			st.startedItems[str(item["id"])] = true
		}
	case "item.completed":
		item, _ := msg["item"].(map[string]any)
		if item == nil {
			st.IgnoredLines++
			return nil
		}
		id := str(item["id"])
		switch item["type"] {
		case "agent_message":
			text := str(item["text"])
			if text != "" {
				out = append(out, Event{Type: EvText, Delta: text})
			}
			out = append(out, ParseDelegateMarkers(text, id)...)
			if mk, found, why := ParseCompletionMarker(text); found {
				if why != "" {
					st.InvalidMarkers++
					out = append(out, Event{Type: EvCompletionInvalid, Message: why})
				} else {
					out = append(out, Event{Type: EvCompletionClaim, Summary: mk.Summary, EvidenceRefs: mk.EvidenceRefs, Payload: mk.Payload})
				}
			}
		case "reasoning":
			if t := str(item["text"]); t != "" {
				out = append(out, Event{Type: EvReasoning, Delta: t})
			}
		case "command_execution":
			if !st.startedItems[id] {
				if r := codexRequest(item); r != nil {
					out = append(out, *r)
				}
			}
			var exit any
			ok := item["status"] != "failed" && item["status"] != "declined"
			if ec, isNum := item["exit_code"].(float64); isNum {
				exit = ec
				ok = ok && ec == 0
			}
			status := "ok"
			if item["status"] == "declined" {
				status = "denied"
			} else if !ok {
				status = "error"
			}
			out = append(out, Event{Type: EvToolCallComplete, CallID: id, Status: status, Output: map[string]any{"exit_code": exit, "output": str(item["aggregated_output"])}})
		case "mcp_tool_call", "web_search":
			if !st.startedItems[id] {
				if r := codexRequest(item); r != nil {
					out = append(out, *r)
				}
			}
			status := "ok"
			if item["status"] == "failed" {
				status = "error"
			}
			out = append(out, Event{Type: EvToolCallComplete, CallID: id, Status: status, Output: item["result"]})
		case "file_change":
			if item["status"] == "failed" {
				return out
			}
			changes, _ := item["changes"].([]any)
			for _, c := range changes {
				if m, ok := c.(map[string]any); ok {
					if p := str(m["path"]); p != "" {
						out = append(out, Event{Type: EvFileWrite, Path: p})
					}
				}
			}
		case "todo_list":
		case "error":
			m := str(item["message"])
			if m == "" {
				m = "codex item error"
			}
			out = append(out, Event{Type: EvError, Code: "UPSTREAM_TRANSIENT", Message: m, Retryable: true})
		default:
			st.IgnoredLines++
		}
	case "turn.completed":
		u, _ := msg["usage"].(map[string]any)
		in, cached, o := num(u["input_tokens"]), num(u["cached_input_tokens"]), num(u["output_tokens"])
		out = append(out, Event{Type: EvUsage, TokensIn: int64(in), TokensOut: int64(o), USD: st.usd(in, cached, o)}, Event{Type: EvTurnComplete})
		st.Ended = true
	case "turn.failed":
		m := "turn failed"
		if e, ok := msg["error"].(map[string]any); ok && str(e["message"]) != "" {
			m = str(e["message"])
		}
		code := CodexErrorCode(m)
		out = append(out, Event{Type: EvError, Code: code, Message: m, Retryable: retryableCode(code)}, Event{Type: EvTurnComplete})
		st.Ended = true
	case "error":
		m := str(msg["message"])
		if m == "" {
			m = "codex error"
		}
		code := CodexErrorCode(m)
		out = append(out, Event{Type: EvError, Code: code, Message: m, Retryable: retryableCode(code)})
	default:
		st.IgnoredLines++
	}
	return out
}

// ComposeCodexPrompt: first turn gets the instructions prefixed (instruction_delivery = first_user_prefix).
func ComposeCodexPrompt(h *SessionHandle, in TurnInput) string {
	msg := ComposeTurnPrompt(in)
	if h.VendorSessionID == "" && h.Spec.SystemPrompt != "" {
		return "<msn:instructions>\n" + h.Spec.SystemPrompt + "\n</msn:instructions>\n\n" + msg
	}
	return msg
}

// BuildCodexArgs composes the `codex` argv for one turn.
func BuildCodexArgs(h *SessionHandle, in TurnInput, extra []string) []string {
	sb := "workspace-write"
	if h.Spec.PermissionMode == "plan" {
		sb = "read-only"
	}
	args := []string{"exec", "--json", "--model", h.Model, "--sandbox", sb}
	if h.Spec.Workdir != "" {
		args = append(args, "--cd", h.Spec.Workdir)
	}
	args = append(args, "--skip-git-repo-check")
	args = append(args, extra...)
	if h.VendorSessionID != "" {
		args = append(args, "resume", h.VendorSessionID)
	}
	return append(args, ComposeCodexPrompt(h, in))
}

// CodexExecutor runs `codex exec --json` (inside the sandbox via the Spawner). Codex has no pre-tool hook in
// exec mode: containment relies on the sandbox + egress proxy, and tool events are audited post hoc.
type CodexExecutor struct {
	*cliExecutor
	prices    map[string]ModelPrice
	mu        sync.Mutex
	LastState map[string]*CodexStreamState
}

// NewCodex creates the executor. bin defaults to "codex".
func NewCodex(sp Spawner, bin, version string, prices map[string]ModelPrice, extra []string) *CodexExecutor {
	if bin == "" {
		bin = "codex"
	}
	if version == "" {
		version = "0.x"
	}
	return &CodexExecutor{cliExecutor: newCLI("codex@"+version, bin, sp, extra), prices: prices, LastState: map[string]*CodexStreamState{}}
}

func (e *CodexExecutor) ID() string                   { return e.id }
func (e *CodexExecutor) ToolExecution() ToolExecution { return NativeHooked }
func (e *CodexExecutor) Capabilities() Capabilities   { return CodexCapabilities }
func (e *CodexExecutor) Start(_ context.Context, s SessionSpec) (*SessionHandle, error) {
	return e.start(s), nil
}
func (e *CodexExecutor) RunTurn(ctx context.Context, h *SessionHandle, in TurnInput) (<-chan Event, error) {
	st := NewCodexStreamState(h.Model, e.prices)
	e.mu.Lock()
	e.LastState[h.SessionID] = st
	e.mu.Unlock()
	return e.run(ctx, h, BuildCodexArgs(h, in, e.extra), func(l string) []Event { return ParseCodexEventLine(l, st) }, func() string { return st.ThreadID })
}
func (e *CodexExecutor) Steer(context.Context, *SessionHandle, string) error {
	return ErrSteeringUnsupported
}
func (e *CodexExecutor) Checkpoint(_ context.Context, h *SessionHandle) (CheckpointRef, error) {
	return e.checkpoint("cxcp", h), nil
}
func (e *CodexExecutor) Resume(_ context.Context, ref CheckpointRef) (*SessionHandle, error) {
	return e.resume(ref), nil
}
func (e *CodexExecutor) Terminate(_ context.Context, h *SessionHandle, _ string) error {
	e.terminate(h)
	if h != nil {
		e.mu.Lock()
		delete(e.LastState, h.SessionID) // per-turn parser state of an ended session
		e.mu.Unlock()
	}
	return nil
}
