package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"

	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
)

// TOOL_RESULT policy phase for sandbox-local tool output (docs/06 §5; platform PolicyPhase TOOL_RESULT).
//
// The Tool Gateway screens its own results; sandbox-local tools (fs.read, shell.exec, test.run …) never pass through
// it, so the harness asks the PDP itself, AFTER the tool ran and BEFORE the output is fed back to the agent:
//   - the output travels in PolicyRequest.content as JSON (the PDP parses JSON content, RedactionPolicy walks every
//     string and answers `transform` with the redacted value in transformed_content);
//   - args carry only {tool_id, call_id, trust} — never `command`: the engine would re-run shell analysis on it;
//   - transform ⇒ the items are replaced by the transformed (redacted) items; an unparseable transform withholds;
//   - deny ⇒ the output is withheld (a short notice is fed back, never the raw content); ask ⇒ treated as deny for
//     the content (the session is not paused: the side effect already happened, only the content is held back);
//   - TOOL_RESULT is NOT a fail-closed phase (platform FAIL_CLOSED_PHASES): if the PDP is unavailable the output is
//     kept (still framed as untrusted data) and the gap is journaled on the tool.completed entry (result_policy).
//
// The decision is journaled inside the tool.completed payload rather than as its own policy.decided entry so the
// replay decision trace (which replays recorded tool results without re-screening) stays stable.

const resultPolicyAction = "result" // same action the Tool Gateway sends for TOOL_RESULT

func (c *Controller) screenResult(ctx context.Context, s *Session, e adapters.Event, dd decision, tr ToolResult) ToolResult {
	if !dd.Desc.Local || !tr.OK || len(tr.Items) == 0 {
		frameUntrusted(&tr, "")
		return tr
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(tr.Items)
	toolID := firstNonEmpty(dd.Desc.ToolID, tr.ToolID)
	args := map[string]any{"tool_id": toolID, "call_id": e.CallID, "trust": tr.Trust}
	pd := c.policy(ctx, s, "TOOL_RESULT", e.Capability, resultPolicyAction, toolID, args, dd.SE, strings.TrimSuffix(buf.String(), "\n"))
	rp := map[string]any{"phase": "TOOL_RESULT", "decision": decisionMap(pd)}
	switch {
	case isHarnessFailClosed(pd):
		// PDP unavailable: TOOL_RESULT fails open (the output stays untrusted-framed); journal the gap
		rp["applied"], rp["gap"] = "kept", "policy unavailable (TOOL_RESULT fails open): "+pd.Reason
		c.D.Log.Warn("TOOL_RESULT policy unavailable; output kept (fail-open)", "call_id", e.CallID, "reason", pd.Reason)
	case pd.Verdict == "transform":
		var items []map[string]any
		if err := json.Unmarshal([]byte(pd.TransformedContent), &items); err != nil || items == nil {
			withhold(&tr, "the redacted output could not be read")
			rp["applied"] = "withheld"
		} else {
			tr.Items = items
			rp["applied"] = "transformed"
		}
	case pd.Verdict == "deny" || pd.Verdict == "ask":
		withhold(&tr, pd.Reason)
		rp["applied"] = "withheld"
	default:
		rp["applied"] = "allowed"
	}
	tr.ResultPolicy = rp
	frameUntrusted(&tr, "")
	return tr
}

// isHarnessFailClosed reports the harness-synthesised decision for an unreachable/invalid PDP (Controller.policy).
func isHarnessFailClosed(pd *platformv1.PolicyDecision) bool {
	for _, p := range pd.GetDecidingPolicies() {
		if p == "harness.fail_closed" {
			return true
		}
	}
	return false
}

// withhold replaces the output by a short notice; the exit status stays (machine-usable, never sensitive).
func withhold(tr *ToolResult, reason string) {
	item := map[string]any{"withheld": true}
	if len(tr.Items) > 0 {
		for _, k := range []string{"exit_code", "timed_out"} {
			if v, ok := tr.Items[0][k]; ok {
				item[k] = v
			}
		}
	}
	tr.Items = []map[string]any{item}
	tr.Message = "Tool output withheld by policy (TOOL_RESULT): " + reason
}
