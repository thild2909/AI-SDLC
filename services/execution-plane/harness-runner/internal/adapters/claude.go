package adapters

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// ---------------------------------------------------------------- completion marker protocol

var markerRe = regexp.MustCompile(`(?s)<msn:completion>(.*?)</msn:completion>`)

// CompletionMarker is the only way an agent may claim completion:
//
//	<msn:completion>{"summary":"...","evidence_refs":["ev_1"]}</msn:completion>
//
// Free-text "I'm done" is never a claim.
type CompletionMarker struct {
	Summary      string
	EvidenceRefs []string
	Payload      map[string]any // the whole JSON object (role output schema fields)
}

// ExtractCompletionMarker returns (marker, found, valid).
func ExtractCompletionMarker(text string) (CompletionMarker, bool, bool) {
	mk, found, why := ParseCompletionMarker(text)
	return mk, found, found && why == ""
}

var fenceRe = regexp.MustCompile("(?s)^```[A-Za-z0-9_-]*\\s*(.*?)\\s*```$")

// ParseCompletionMarker parses the LAST <msn:completion> marker of text (an agent may quote the format earlier).
// Markdown code fences around the JSON are tolerated. why != "" ⇒ found but invalid (the reason, for the agent).
func ParseCompletionMarker(text string) (mk CompletionMarker, found bool, why string) {
	all := markerRe.FindAllStringSubmatch(text, -1)
	if len(all) == 0 {
		return CompletionMarker{}, false, ""
	}
	body := strings.TrimSpace(all[len(all)-1][1])
	if f := fenceRe.FindStringSubmatch(body); f != nil {
		body = strings.TrimSpace(f[1])
	}
	var v map[string]any
	if err := json.Unmarshal([]byte(body), &v); err != nil {
		return CompletionMarker{}, true, "invalid JSON: " + err.Error()
	}
	s, ok := v["summary"].(string)
	if !ok {
		return CompletionMarker{}, true, `"summary" (string) is missing`
	}
	out := CompletionMarker{Summary: s, EvidenceRefs: []string{}, Payload: v}
	refs, _ := v["evidence_refs"].([]any)
	if refs == nil {
		refs, _ = v["evidenceRefs"].([]any)
	}
	for _, r := range refs {
		if rs, ok := r.(string); ok {
			out.EvidenceRefs = append(out.EvidenceRefs, rs)
		}
	}
	return out, true, ""
}

// ---------------------------------------------------------------- tool name mapping

// claudeToolCapability maps Claude Code tools onto the capabilities roles are granted (agents/roles/*.json):
// file search / listing are reads (fs.read), the todo list is todo.write, and inspecting / stopping a background
// shell belongs to shell.exec — otherwise these everyday tools were denied as unknown capabilities and the agent fell
// back to shell pipelines (each one a shell-analyzer decision, often an approval).
var claudeToolCapability = map[string]string{
	"Bash": "shell.exec", "BashOutput": "shell.exec", "KillShell": "shell.exec", "KillBash": "shell.exec",
	"Read": "fs.read", "Write": "fs.write", "Edit": "fs.write", "MultiEdit": "fs.write", "NotebookEdit": "fs.write",
	"Glob": "fs.read", "Grep": "fs.read", "LS": "fs.read", "NotebookRead": "fs.read",
	"WebFetch": "web.fetch", "WebSearch": "web.search", "Task": "agent.spawn", "TodoWrite": "todo.write",
}
var mcpToolRe = regexp.MustCompile(`^mcp__([^_].*?)__(.+)$`)

// ClaudeToolCapability maps a Claude Code tool name to a neutral capability id.
func ClaudeToolCapability(name string) string {
	if c, ok := claudeToolCapability[name]; ok {
		return c
	}
	if m := mcpToolRe.FindStringSubmatch(name); m != nil {
		return "mcp." + m[1] + "." + m[2]
	}
	return "claude." + name
}

// ClaudeWriteTools imply file.before_write.
var ClaudeWriteTools = map[string]bool{"Write": true, "Edit": true, "MultiEdit": true, "NotebookEdit": true}

// ---------------------------------------------------------------- stream parser

// ClaudeStreamState accumulates per-turn parser state.
type ClaudeStreamState struct {
	SessionID      string
	Model          string
	Tools          []string
	IgnoredLines   int
	InvalidMarkers int
	SawResult      bool
	ResultText     string
	// Price, when set, replaces the CLI's own `total_cost_usd` (priced as Anthropic models): through the model relay
	// the gateway may serve another provider (e.g. DeepSeek), so cost is computed from tokens at that price.
	Price        *ModelPrice
	toolUseNames map[string]string
}

// NewClaudeStreamState creates an empty state.
func NewClaudeStreamState() *ClaudeStreamState {
	return &ClaudeStreamState{toolUseNames: map[string]string{}}
}

var deniedRe = regexp.MustCompile(`(?i)(permission to use .* (?:has been|was) denied|blocked by .*hook|hook .*(?:blocked|denied)|\bdenied by (?:msn )?policy\b|operation blocked|\bPOLICY_DENY\b)`)
var (
	rateLimitRe = regexp.MustCompile(`(?i)rate.?limit|\b429\b`)
	transientRe = regexp.MustCompile(`(?i)overloaded|\b5\d\d\b|timeout|ECONNRESET`)
	loginRe     = regexp.MustCompile(`(?i)invalid api key|authentication|\b401\b|please run /login`)
)

// ClaudeResultErrorCode maps a failed `result` line to an error code.
func ClaudeResultErrorCode(subtype, text string) string {
	switch {
	case subtype == "error_max_turns":
		return "BUDGET_EXHAUSTED"
	case rateLimitRe.MatchString(text):
		return "RATE_LIMITED"
	case transientRe.MatchString(text):
		return "UPSTREAM_TRANSIENT"
	case loginRe.MatchString(text):
		return "NEED_LOGIN"
	}
	return "UPSTREAM_BROKEN"
}

// retryableCode: the herr retryable class (RATE_LIMITED / BUSY retried with backoff; never permission / policy).
func retryableCode(c string) bool { return herr.Code(c).Retryable() }

func num(v any) float64 {
	f, _ := v.(float64)
	return f
}

func toolResultText(content any) string {
	switch t := content.(type) {
	case string:
		return t
	case []any:
		var b strings.Builder
		for _, c := range t {
			if m, ok := c.(map[string]any); ok {
				if s, ok := m["text"].(string); ok {
					b.WriteString(s)
				}
			}
		}
		return b.String()
	}
	return ""
}

// ParseClaudeStreamLine normalizes one stream-json line. Unknown / non-JSON lines are tolerated and counted.
func ParseClaudeStreamLine(line string, st *ClaudeStreamState) []Event {
	line = strings.TrimSpace(line)
	if line == "" {
		return nil
	}
	var msg map[string]any
	if err := json.Unmarshal([]byte(line), &msg); err != nil {
		st.IgnoredLines++
		return nil
	}
	typ, _ := msg["type"].(string)
	if typ == "" {
		st.IgnoredLines++
		return nil
	}
	var out []Event
	switch typ {
	case "system":
		switch msg["subtype"] {
		case "init":
			if s, ok := msg["session_id"].(string); ok {
				st.SessionID = s
			}
			if s, ok := msg["model"].(string); ok {
				st.Model = s
			}
			if ts, ok := msg["tools"].([]any); ok {
				st.Tools = nil
				for _, t := range ts {
					if s, ok := t.(string); ok {
						st.Tools = append(st.Tools, s)
					}
				}
			}
		case "compact_boundary":
			out = append(out, Event{Type: EvCompactionComplete})
		}
	case "assistant":
		for _, b := range contentBlocks(msg) {
			switch b["type"] {
			case "text":
				if s, ok := b["text"].(string); ok {
					out = append(out, Event{Type: EvText, Delta: s})
				}
			case "thinking":
				if s, ok := b["thinking"].(string); ok {
					out = append(out, Event{Type: EvReasoning, Delta: s})
				}
			case "tool_use":
				id, _ := b["id"].(string)
				name, _ := b["name"].(string)
				if id == "" || name == "" {
					continue
				}
				args, _ := b["input"].(map[string]any)
				if args == nil {
					args = map[string]any{}
				}
				st.toolUseNames[id] = name
				out = append(out, Event{Type: EvToolCallRequest, CallID: id, Capability: ClaudeToolCapability(name), Args: args})
				if name == "Task" {
					out = append(out, Event{Type: EvSubagentStarted, AgentRunID: id})
				}
				if ClaudeWriteTools[name] {
					path, _ := args["file_path"].(string)
					if path == "" {
						path, _ = args["notebook_path"].(string)
					}
					if path != "" {
						ev := Event{Type: EvFileWrite, Path: path}
						if c, ok := args["content"].(string); ok && name == "Write" {
							ev.Content = &c
						}
						out = append(out, ev)
					}
				}
			}
		}
	case "user":
		for _, b := range contentBlocks(msg) {
			if b["type"] != "tool_result" {
				continue
			}
			id, _ := b["tool_use_id"].(string)
			if id == "" {
				continue
			}
			text := toolResultText(b["content"])
			status := "ok"
			if isErr, _ := b["is_error"].(bool); isErr {
				status = "error"
				if deniedRe.MatchString(text) {
					status = "denied"
				}
			}
			out = append(out, Event{Type: EvToolCallComplete, CallID: id, Status: status, Output: text})
			if st.toolUseNames[id] == "Task" {
				out = append(out, Event{Type: EvSubagentCompleted, AgentRunID: id})
			}
		}
	case "result":
		st.SawResult = true
		if s, ok := msg["session_id"].(string); ok {
			st.SessionID = s
		}
		text, _ := msg["result"].(string)
		st.ResultText = text
		u, _ := msg["usage"].(map[string]any)
		usd := num(msg["total_cost_usd"])
		if p := st.Price; p != nil {
			usd = (num(u["input_tokens"])+num(u["cache_creation_input_tokens"]))*p.InputPer1M/1e6 +
				num(u["cache_read_input_tokens"])*p.CachedInputPer1M/1e6 + num(u["output_tokens"])*p.OutputPer1M/1e6
		}
		// The token budget meters fresh tokens: cache reads re-read the same context every agent turn (an agentic CLI
		// re-sends its whole transcript) and are ~1/10–1/30 of the input price — they are charged in USD (above), not
		// counted against the token budget, which a 50-tool-call session would otherwise exhaust on context alone.
		out = append(out, Event{Type: EvUsage,
			TokensIn:  int64(num(u["input_tokens"]) + num(u["cache_creation_input_tokens"])),
			TokensOut: int64(num(u["output_tokens"])), USD: usd})
		subtype, _ := msg["subtype"].(string)
		if subtype == "" {
			subtype = "unknown"
		}
		if isErr, _ := msg["is_error"].(bool); subtype != "success" || isErr {
			code := ClaudeResultErrorCode(subtype, text)
			m := text
			if m == "" {
				m = "claude result " + subtype
			}
			out = append(out, Event{Type: EvError, Code: code, Message: m, Retryable: retryableCode(code)})
		} else {
			out = append(out, ParseDelegateMarkers(text, st.SessionID)...)
			if mk, found, why := ParseCompletionMarker(text); found {
				if why != "" {
					st.InvalidMarkers++
					out = append(out, Event{Type: EvCompletionInvalid, Message: why})
				} else {
					out = append(out, Event{Type: EvCompletionClaim, Summary: mk.Summary, EvidenceRefs: mk.EvidenceRefs, Payload: mk.Payload})
				}
			}
		}
		out = append(out, Event{Type: EvTurnComplete})
	default:
		st.IgnoredLines++
	}
	return out
}

func contentBlocks(msg map[string]any) []map[string]any {
	m, _ := msg["message"].(map[string]any)
	arr, _ := m["content"].([]any)
	var out []map[string]any
	for _, x := range arr {
		if b, ok := x.(map[string]any); ok {
			out = append(out, b)
		}
	}
	return out
}

// ComposeTurnPrompt: native executors do not take harness tool results; any are summarised as untrusted data.
func ComposeTurnPrompt(in TurnInput) string {
	if len(in.ToolResults) == 0 {
		return in.Message
	}
	type r struct {
		CallID    string `json:"call_id"`
		Status    string `json:"status"`
		Message   string `json:"message,omitempty"`
		ErrorCode string `json:"error_code,omitempty"`
	}
	rs := make([]r, 0, len(in.ToolResults))
	for _, t := range in.ToolResults {
		rs = append(rs, r{t.CallID, t.Status, t.Message, t.ErrorCode})
	}
	b, _ := json.Marshal(rs)
	return in.Message + "\n\n<msn:tool-results untrusted=\"true\">" + string(b) + "</msn:tool-results>"
}

// BuildClaudeArgs composes the `claude` argv for one turn.
func BuildClaudeArgs(h *SessionHandle, in TurnInput, extra []string) []string {
	spec := h.Spec
	args := []string{"-p", ComposeTurnPrompt(in), "--output-format", "stream-json", "--verbose", "--model", h.Model}
	// every invocation: Claude Code does not persist an appended system prompt in the session transcript, so a
	// resumed turn without it loses the completion protocol / output schema instructions
	if spec.SystemPrompt != "" {
		args = append(args, "--append-system-prompt", spec.SystemPrompt)
	}
	if len(spec.AllowedTools) > 0 {
		args = append(args, "--allowedTools", strings.Join(spec.AllowedTools, ","))
	}
	if len(spec.DeniedTools) > 0 {
		args = append(args, "--disallowedTools", strings.Join(spec.DeniedTools, ","))
	}
	pm := spec.PermissionMode
	if pm == "" {
		pm = "default"
	}
	args = append(args, "--permission-mode", pm)
	if h.VendorSessionID != "" {
		args = append(args, "--resume", h.VendorSessionID)
	}
	return append(args, extra...)
}

// ---------------------------------------------------------------- CLI executor base

type cliExecutor struct {
	id        string
	bin       string
	spawner   Spawner
	extra     []string
	mu        sync.Mutex
	seq       int
	inflight  map[string]Process
	cancelled map[string]bool
}

func newCLI(id, bin string, sp Spawner, extra []string) *cliExecutor {
	return &cliExecutor{id: id, bin: bin, spawner: sp, extra: extra, inflight: map[string]Process{}, cancelled: map[string]bool{}}
}

func (c *cliExecutor) start(spec SessionSpec) *SessionHandle {
	return &SessionHandle{SessionID: spec.SessionID, ExecutorID: c.id, Model: spec.Model, Spec: spec}
}

func (c *cliExecutor) checkpoint(prefix string, h *SessionHandle) CheckpointRef {
	c.mu.Lock()
	c.seq++
	n := c.seq
	c.mu.Unlock()
	return CheckpointRef{CheckpointID: fmt.Sprintf("%s_%s_%d_%d", prefix, h.SessionID, time.Now().UnixNano(), n), ExecutorID: c.id, SessionID: h.SessionID,
		VendorSessionID: h.VendorSessionID, Turn: h.Turn, Model: h.Model, Spec: h.Spec, State: map[string]any{"resumable": h.VendorSessionID != ""}}
}

func (c *cliExecutor) resume(ref CheckpointRef) *SessionHandle {
	return &SessionHandle{SessionID: ref.SessionID, ExecutorID: c.id, VendorSessionID: ref.VendorSessionID, Turn: ref.Turn, Model: ref.Model, Spec: ref.Spec}
}

func (c *cliExecutor) terminate(h *SessionHandle) {
	c.mu.Lock()
	p := c.inflight[h.SessionID]
	if p != nil {
		c.cancelled[h.SessionID] = true
	}
	c.mu.Unlock()
	if p != nil {
		p.Kill()
	}
}

// run spawns the CLI and pumps parsed events. parse returns events and whether the turn ended.
func (c *cliExecutor) run(ctx context.Context, h *SessionHandle, args []string, parse func(string) []Event, vendorID func() string) (<-chan Event, error) {
	opts := SpawnOptions{Cwd: h.Spec.Workdir, Env: h.Spec.Env}
	proc, err := c.spawner.Spawn(ctx, c.bin, args, opts)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.inflight[h.SessionID] = proc
	delete(c.cancelled, h.SessionID)
	c.mu.Unlock()
	ch := make(chan Event, 64)
	go func() {
		defer close(ch)
		em := emitter{context.Background(), ch}
		ended := false
		stop := context.AfterFunc(ctx, proc.Kill)
		defer stop()
		for line := range proc.Lines() {
			for _, e := range parse(line) {
				if e.Type == EvTurnComplete {
					ended = true
				}
				em.send(e)
			}
			if v := vendorID(); v != "" {
				h.VendorSessionID = v
			}
		}
		exit := proc.Wait()
		c.mu.Lock()
		cancelled := c.cancelled[h.SessionID] || ctx.Err() != nil
		delete(c.inflight, h.SessionID)
		c.mu.Unlock()
		if v := vendorID(); v != "" {
			h.VendorSessionID = v
		}
		h.Turn++
		if !ended {
			if cancelled {
				em.send(Event{Type: EvTurnCancelled})
				return
			}
			stderr := strings.TrimSpace(proc.Stderr())
			if len(stderr) > 2000 {
				stderr = stderr[:2000]
			}
			msg := fmt.Sprintf("%s stream ended without a result", c.bin)
			if exit.ExitCode != 0 {
				msg = fmt.Sprintf("%s exited with code %d", c.bin, exit.ExitCode)
				if stderr != "" {
					msg += ": " + stderr
				}
			}
			em.send(Event{Type: EvError, Code: "UPSTREAM_BROKEN", Message: msg, Retryable: true})
			em.send(Event{Type: EvTurnComplete})
		}
	}()
	return ch, nil
}

// ClaudeCodeExecutor spawns `claude -p --output-format stream-json --verbose` (inside the sandbox via the Spawner).
// Tools are executed natively by Claude Code; enforcement is the PreToolUse hook shim (cmd/hook-shim).
type ClaudeCodeExecutor struct {
	*cliExecutor
	mu        sync.Mutex
	LastState map[string]*ClaudeStreamState
	// Price overrides the CLI-reported cost (model relay to a non-Anthropic provider); nil ⇒ CLI cost.
	Price *ModelPrice
}

// NewClaudeCode creates the executor. bin defaults to "claude".
func NewClaudeCode(sp Spawner, bin, version string, extra []string) *ClaudeCodeExecutor {
	if bin == "" {
		bin = "claude"
	}
	if version == "" {
		version = "2.x"
	}
	return &ClaudeCodeExecutor{cliExecutor: newCLI("claude-code@"+version, bin, sp, extra), LastState: map[string]*ClaudeStreamState{}}
}

func (e *ClaudeCodeExecutor) ID() string                   { return e.id }
func (e *ClaudeCodeExecutor) ToolExecution() ToolExecution { return NativeHooked }
func (e *ClaudeCodeExecutor) Capabilities() Capabilities   { return ClaudeCodeCapabilities }
func (e *ClaudeCodeExecutor) Start(_ context.Context, s SessionSpec) (*SessionHandle, error) {
	return e.start(s), nil
}
func (e *ClaudeCodeExecutor) RunTurn(ctx context.Context, h *SessionHandle, in TurnInput) (<-chan Event, error) {
	st := NewClaudeStreamState()
	st.Price = e.Price
	e.mu.Lock()
	e.LastState[h.SessionID] = st
	e.mu.Unlock()
	return e.run(ctx, h, BuildClaudeArgs(h, in, e.extra), func(l string) []Event { return ParseClaudeStreamLine(l, st) }, func() string { return st.SessionID })
}
func (e *ClaudeCodeExecutor) Steer(context.Context, *SessionHandle, string) error {
	return ErrSteeringUnsupported
}
func (e *ClaudeCodeExecutor) Checkpoint(_ context.Context, h *SessionHandle) (CheckpointRef, error) {
	return e.checkpoint("cccp", h), nil
}
func (e *ClaudeCodeExecutor) Resume(_ context.Context, ref CheckpointRef) (*SessionHandle, error) {
	return e.resume(ref), nil
}
func (e *ClaudeCodeExecutor) Terminate(_ context.Context, h *SessionHandle, _ string) error {
	e.terminate(h)
	if h != nil {
		e.mu.Lock()
		delete(e.LastState, h.SessionID) // per-turn parser state of an ended session
		e.mu.Unlock()
	}
	return nil
}
