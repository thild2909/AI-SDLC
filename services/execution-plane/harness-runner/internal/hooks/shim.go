package hooks

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"
)

// ShimEnv is what the shim reads from its environment (set by the harness in the sandbox).
type ShimEnv struct {
	Endpoint  string // MSN_HOOK_ENDPOINT
	Token     string // MSN_HOOK_TOKEN
	SessionID string // MSN_HARNESS_SESSION_ID
	Timeout   time.Duration
}

// RunShim implements the Claude Code hook shim: read the hook JSON from stdin, forward it to the harness hook
// endpoint and map the decision to Claude Code semantics. Any failure (missing env, oversized/invalid input,
// transport error, non-200, invalid verdict) fails CLOSED for gating events (PreToolUse, Stop, SubagentStop,
// UserPromptSubmit, PreCompact, SessionStart) and open for informational ones.
func RunShim(ctx context.Context, event string, stdin io.Reader, e ShimEnv, client *http.Client) ShimOutput {
	raw, err := io.ReadAll(io.LimitReader(stdin, MaxHookBody+1))
	ev := ClaudeEvent(event)
	if event == "" {
		var m struct {
			Name string `json:"hook_event_name"`
		}
		_ = json.Unmarshal(raw, &m)
		ev = ClaudeEvent(m.Name)
	}
	if !IsClaudeEvent(string(ev)) {
		// unknown event: we cannot know whether it gates — fail closed with a blocking exit code
		return ShimOutput{ExitCode: 2, Stderr: fmt.Sprintf("MSN hook shim: unknown hook event %q (fail-closed)", ev)}
	}
	if err != nil {
		return FailClosedOutput(ev, "cannot read hook input")
	}
	if e.Endpoint == "" || e.Token == "" || e.SessionID == "" {
		return FailClosedOutput(ev, "MSN_HOOK_ENDPOINT / MSN_HOOK_TOKEN / MSN_HARNESS_SESSION_ID not set")
	}
	req := BuildWireRequest(ev, e.SessionID, raw, MaxHookBody)
	body, err := json.Marshal(req)
	if err != nil {
		return FailClosedOutput(ev, "cannot encode request")
	}
	if e.Timeout <= 0 {
		e.Timeout = 8 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, e.Timeout)
	defer cancel()
	hr, err := http.NewRequestWithContext(cctx, http.MethodPost, e.Endpoint, bytes.NewReader(body))
	if err != nil {
		return FailClosedOutput(ev, "invalid endpoint")
	}
	hr.Header.Set("Content-Type", "application/json")
	hr.Header.Set("Authorization", "Bearer "+e.Token)
	hr.Header.Set("X-MSN-Session", e.SessionID)
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(hr)
	if err != nil {
		return FailClosedOutput(ev, "harness unreachable: "+err.Error())
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return FailClosedOutput(ev, fmt.Sprintf("harness returned HTTP %d", resp.StatusCode))
	}
	var wr WireResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, MaxHookBody)).Decode(&wr); err != nil || !ValidVerdict(wr.Verdict) {
		return FailClosedOutput(ev, "invalid harness response")
	}
	reason := wr.Reason
	if wr.Feedback != "" {
		reason = wr.Feedback
	}
	return MapDecisionToClaudeCode(ev, wr.Verdict, reason, wr.Transformed)
}
