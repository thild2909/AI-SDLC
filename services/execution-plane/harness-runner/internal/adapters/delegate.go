package adapters

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// EvDelegationRequest: a native CLI asked for a platform-level sub-task with a <msn:delegate> marker. The harness
// runs it as an agent.delegate call through the full permission pipeline (Args = the marker's JSON object).
const EvDelegationRequest EventType = "delegation_request"

var delegateRe = regexp.MustCompile(`(?s)<msn:delegate>(.*?)</msn:delegate>`)

// DelegateMarkerHelp is the protocol text native agents get (system prompt) when delegation is enabled.
const DelegateMarkerHelp = "To hand a self-contained part of your task to another agent (a platform sub-task with its own role, " +
	"ownership and budget), end your message with one marker per sub-task: <msn:delegate>{\"role\":\"qa\",\"goal\":\"...\"," +
	"\"acceptance\":[\"...\"],\"ownership_paths\":[\"...\"],\"side_effect_class\":\"SE1\"}</msn:delegate>. Ownership paths must be " +
	"inside yours; you cannot write them nor complete until the sub-task's result is delivered to you."

// ParseDelegateMarkers returns one delegation request event per <msn:delegate> marker of text (call ids derive from
// turnKey and the marker body: stable across a replay of the same turn). Invalid markers become EvCompletionInvalid-style errors in Message.
func ParseDelegateMarkers(text, turnKey string) []Event {
	var out []Event
	for i, m := range delegateRe.FindAllStringSubmatch(text, -1) {
		body := strings.TrimSpace(m[1])
		if f := fenceRe.FindStringSubmatch(body); f != nil {
			body = strings.TrimSpace(f[1])
		}
		var args map[string]any
		// stable per (session/turn key, marker body): a replayed turn maps to the same call, never a second child
		sum := sha256.Sum256([]byte(turnKey + "|" + body))
		id := fmt.Sprintf("delegate-%s-%d", hex.EncodeToString(sum[:6]), i+1)
		if err := json.Unmarshal([]byte(body), &args); err != nil {
			out = append(out, Event{Type: EvDelegationRequest, CallID: id, Capability: "agent.delegate", Message: "invalid <msn:delegate> JSON: " + err.Error()})
			continue
		}
		out = append(out, Event{Type: EvDelegationRequest, CallID: id, Capability: "agent.delegate", Args: args})
	}
	return out
}
