package hooks

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// ClaudeEvent is a Claude Code hook event name.
type ClaudeEvent string

// ClaudeEvents in canonical order.
var ClaudeEvents = []ClaudeEvent{"PreToolUse", "PostToolUse", "UserPromptSubmit", "Notification", "Stop", "SubagentStop", "PreCompact", "SessionStart", "SessionEnd"}

// ClaudeEventMap: vendor event → neutral event.
var ClaudeEventMap = map[ClaudeEvent]Event{
	"PreToolUse": ToolBefore, "PostToolUse": ToolAfter, "UserPromptSubmit": LLMBefore,
	"Notification": SessionPause, // Claude waits for permission/input: the session is effectively paused
	"Stop":         CompletionClaim, "SubagentStop": CompletionClaim, "PreCompact": CompactionBefore,
	"SessionStart": SessionStart, "SessionEnd": SessionEnd,
}

// ClaudeEventFailMode: shim-side fail mode per vendor event (closed = block on any shim/transport failure).
var ClaudeEventFailMode = map[ClaudeEvent]FailMode{
	"PreToolUse": Closed, "PostToolUse": Open, "UserPromptSubmit": Closed, "Notification": Open,
	"Stop": Closed, "SubagentStop": Closed, "PreCompact": Closed, "SessionStart": Closed, "SessionEnd": Open,
}

var claudeFileWriteTools = map[string]bool{"Write": true, "Edit": true, "MultiEdit": true, "NotebookEdit": true}

// IsClaudeEvent reports whether s is a known Claude Code hook event.
func IsClaudeEvent(s string) bool { _, ok := ClaudeEventMap[ClaudeEvent(s)]; return ok }

// NeutralEventsFor returns the neutral events implied by a vendor invocation (writes add file.* events).
func NeutralEventsFor(ev ClaudeEvent, toolName string) []Event {
	primary := ClaudeEventMap[ev]
	if ev == "PreToolUse" && claudeFileWriteTools[toolName] {
		return []Event{primary, FileBeforeWrite}
	}
	if ev == "PostToolUse" && claudeFileWriteTools[toolName] {
		return []Event{primary, FileAfterWrite}
	}
	return []Event{primary}
}

// WireProtocol is the shim ↔ harness protocol id.
const WireProtocol = "msn.hook/v1"

// WireRequest is sent by the shim to POST /v1/hooks/claude-code.
type WireRequest struct {
	Protocol     string          `json:"protocol"`
	Vendor       string          `json:"vendor"`
	VendorEvent  ClaudeEvent     `json:"vendor_event"`
	Events       []Event         `json:"events"`
	SessionID    string          `json:"session_id"`
	VendorSessID string          `json:"vendor_session_id,omitempty"`
	Cwd          string          `json:"cwd,omitempty"`
	ToolName     string          `json:"tool_name,omitempty"`
	ToolInput    map[string]any  `json:"tool_input,omitempty"`
	ToolResponse any             `json:"tool_response,omitempty"`
	Prompt       string          `json:"prompt,omitempty"`
	Truncated    bool            `json:"truncated"`
	Raw          json.RawMessage `json:"raw,omitempty"` // untrusted data
}

// WireResponse is the harness decision.
type WireResponse struct {
	Verdict     Verdict `json:"verdict"`
	Reason      string  `json:"reason,omitempty"`
	Feedback    string  `json:"feedback,omitempty"`
	Transformed any     `json:"transformed,omitempty"`
}

// ShimOutput is what the shim prints and exits with.
type ShimOutput struct {
	ExitCode int
	Stdout   string
	Stderr   string
}

// MapDecisionToClaudeCode maps a verdict to Claude Code hook semantics:
//   - PreToolUse: deny → exit 2 + stderr (tool blocked, reason fed to Claude); allow/ask → exit 0 + permissionDecision;
//     transform → allow with updatedInput.
//   - UserPromptSubmit: deny/ask → exit 2 (no "ask" here: fail safe).
//   - Stop/SubagentStop: deny/ask → {"decision":"block","reason"} (agent must keep working / verify).
//   - PostToolUse: deny → {"decision":"block"} (feedback only, the tool already ran).
//   - SessionStart/PreCompact: deny/ask → {"continue":false,"stopReason"}.
//   - Notification/SessionEnd: informational, exit 0.
func MapDecisionToClaudeCode(ev ClaudeEvent, v Verdict, reason string, transformed any) ShimOutput {
	why := reason
	if why == "" {
		why = "MSN policy verdict: " + string(v)
	}
	ok := func(s string) ShimOutput { return ShimOutput{ExitCode: 0, Stdout: s} }
	js := func(x any) string { b, _ := json.Marshal(x); return string(b) }
	blocked := v == Deny || v == Ask
	switch ev {
	case "PreToolUse":
		if v == Deny {
			return ShimOutput{ExitCode: 2, Stderr: why}
		}
		pd := "allow"
		if v == Ask {
			pd = "ask"
		}
		hso := map[string]any{"hookEventName": "PreToolUse", "permissionDecision": pd, "permissionDecisionReason": why}
		if v == Transform && transformed != nil {
			hso["updatedInput"] = transformed
		}
		return ok(js(map[string]any{"hookSpecificOutput": hso}))
	case "UserPromptSubmit":
		if blocked {
			return ShimOutput{ExitCode: 2, Stderr: why}
		}
		return ok("")
	case "Stop", "SubagentStop":
		if blocked {
			return ok(js(map[string]any{"decision": "block", "reason": why}))
		}
		return ok("")
	case "PostToolUse":
		if v == Deny {
			return ok(js(map[string]any{"decision": "block", "reason": why}))
		}
		return ok("")
	case "SessionStart", "PreCompact":
		if blocked {
			return ok(js(map[string]any{"continue": false, "stopReason": why}))
		}
		return ok("")
	}
	return ok("")
}

// FailClosedOutput is what the shim emits when it cannot reach the harness / input is invalid.
func FailClosedOutput(ev ClaudeEvent, reason string) ShimOutput {
	if ClaudeEventFailMode[ev] == Closed {
		return MapDecisionToClaudeCode(ev, Deny, "MSN hook shim (fail-closed): "+reason, nil)
	}
	return ShimOutput{ExitCode: 0}
}

// SettingsOptions for generating `.claude/settings.json` hooks.
type SettingsOptions struct {
	ShimCommand string // e.g. "/opt/msn/bin/hook-shim"
	Events      []ClaudeEvent
	TimeoutSec  int
	// PreToolUseTimeoutSec (default TimeoutSec): the pre-tool hook may wait for an Inbox approval decision.
	PreToolUseTimeoutSec int
	Matcher              string
}

var safeCmd = regexp.MustCompile(`^[A-Za-z0-9_./:@=-]+$`)

// GenerateClaudeSettings produces the `hooks` object of .claude/settings.json pointing at the shim.
func GenerateClaudeSettings(o SettingsOptions) (map[string]any, error) {
	if o.ShimCommand == "" || !safeCmd.MatchString(o.ShimCommand) {
		return nil, fmt.Errorf("shim command must be a plain path")
	}
	if o.TimeoutSec == 0 {
		o.TimeoutSec = 10
	}
	if o.TimeoutSec < 1 || o.TimeoutSec > 600 {
		return nil, fmt.Errorf("timeout must be in 1..600")
	}
	evs := o.Events
	if len(evs) == 0 {
		evs = ClaudeEvents
	}
	out := map[string]any{}
	for _, e := range evs {
		if !IsClaudeEvent(string(e)) {
			return nil, fmt.Errorf("unknown event %s", e)
		}
		to := o.TimeoutSec
		if e == "PreToolUse" && o.PreToolUseTimeoutSec > 0 {
			if o.PreToolUseTimeoutSec > 3600 {
				return nil, fmt.Errorf("pre-tool timeout must be ≤ 3600")
			}
			to = o.PreToolUseTimeoutSec
		}
		grp := map[string]any{"hooks": []any{map[string]any{"type": "command", "command": o.ShimCommand + " " + string(e), "timeout": to}}}
		if e == "PreToolUse" || e == "PostToolUse" {
			m := o.Matcher
			if m == "" {
				m = "*"
			}
			grp["matcher"] = m
		}
		out[string(e)] = []any{grp}
	}
	return out, nil
}

// ClaudeEventsForProfile: gating events are wired from minimal.
func ClaudeEventsForProfile(p Profile) []ClaudeEvent {
	pick := map[ClaudeEvent]bool{"SessionStart": true, "PreToolUse": true, "Stop": true, "SubagentStop": true}
	if p != Minimal {
		for _, e := range []ClaudeEvent{"PostToolUse", "UserPromptSubmit", "PreCompact", "SessionEnd"} {
			pick[e] = true
		}
	}
	if p == Strict {
		pick["Notification"] = true
	}
	var out []ClaudeEvent
	for _, e := range ClaudeEvents {
		if pick[e] {
			out = append(out, e)
		}
	}
	return out
}

// BuildWireRequest converts raw Claude Code hook stdin into a WireRequest. Oversized or invalid input is marked
// truncated (closed hooks then deny).
func BuildWireRequest(ev ClaudeEvent, sessionID string, raw []byte, maxBytes int) WireRequest {
	req := WireRequest{Protocol: WireProtocol, Vendor: "claude-code", VendorEvent: ev, SessionID: sessionID}
	if len(raw) > maxBytes {
		req.Truncated = true
		req.Events = NeutralEventsFor(ev, "")
		return req
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		req.Truncated = true
		req.Events = NeutralEventsFor(ev, "")
		return req
	}
	str := func(k string) string { s, _ := m[k].(string); return s }
	if e := str("hook_event_name"); e != "" && e != string(ev) && IsClaudeEvent(e) {
		// trust the vendor's own event name over argv only when both are valid and argv was empty
		if ev == "" {
			ev = ClaudeEvent(e)
			req.VendorEvent = ev
		}
	}
	req.VendorSessID, req.Cwd, req.ToolName, req.Prompt = str("session_id"), str("cwd"), strings.TrimSpace(str("tool_name")), str("prompt")
	if ti, ok := m["tool_input"].(map[string]any); ok {
		req.ToolInput = ti
	}
	req.ToolResponse = m["tool_response"]
	req.Raw = raw
	req.Events = NeutralEventsFor(ev, req.ToolName)
	return req
}
