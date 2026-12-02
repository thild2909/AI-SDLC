package loop

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// CandidateOverlay is a Loop C candidate change applied to ONE task (StartTaskRequest.candidate_overlay): held-out /
// shadow evaluation runs a candidate prompt or skill through the real harness without adopting it. It lives in the
// task's loop state only (journaled with its payload hash, so evidence names the candidate that ran); nothing is
// persisted to prompts, skills or routing. Kinds other than prompt / skill are refused (fail closed).
type CandidateOverlay struct {
	CandidateID string         `json:"candidate_id"`
	Kind        string         `json:"kind"`
	Payload     map[string]any `json:"payload,omitempty"`
	// Target: the Loop C target (prompt:<x> | skill:<id>); a skill overlay without payload.name / skill_id is named by it.
	Target string `json:"target,omitempty"`
}

// KWorkspaceChanges journals the accepted completion's base..head file changes (TaskOutcome.changed_files).
const KWorkspaceChanges = "workspace.changes"

// KCandidateOverlay is the journal kind recording the applied overlay.
const KCandidateOverlay = "candidate.overlay_applied"

const maxOverlayText = 32 << 10

var skillNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

func (o *CandidateOverlay) text() string {
	for _, k := range []string{"system_append", "content", "text", "append_markdown", "prompt"} {
		if v, ok := o.Payload[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// Validate checks a candidate overlay (nil is valid: no overlay).
func (o *CandidateOverlay) Validate() error {
	if o == nil {
		return nil
	}
	if strings.TrimSpace(o.CandidateID) == "" {
		return herr.New(herr.BadInput, "candidate_overlay.candidate_id is required")
	}
	t := o.text()
	switch o.Kind {
	case "prompt":
	case "skill":
		if n := o.skillName(); !skillNameRe.MatchString(n) {
			return herr.New(herr.BadInput, "skill overlay needs payload.name ([a-z0-9._-], ≤ 64)")
		}
	default:
		return herr.New(herr.BadInput, "candidate_overlay kind %q is not applicable to a single task (supported: prompt, skill)", o.Kind)
	}
	if t == "" || len(t) > maxOverlayText {
		return herr.New(herr.BadInput, "candidate_overlay payload text must be non-empty and ≤ %d bytes", maxOverlayText)
	}
	return nil
}

// systemText is the overlay's addition to the system prompt.
func (o *CandidateOverlay) systemText() string {
	if o == nil {
		return ""
	}
	switch o.Kind {
	case "prompt":
		return "\n\n" + o.text()
	case "skill":
		n := o.skillName()
		return fmt.Sprintf("\n\n<msn:skill name=%q candidate=%q>\n%s\n</msn:skill>", n, o.CandidateID, o.text())
	}
	return ""
}

// skillName: payload.name, else payload.skill_id (Loop C skill candidates), else the target's skill id.
func (o *CandidateOverlay) skillName() string {
	for _, k := range []string{"name", "skill_id"} {
		if v, _ := o.Payload[k].(string); v != "" {
			return v
		}
	}
	return strings.TrimPrefix(o.Target, "skill:")
}

func (o *CandidateOverlay) journal() map[string]any {
	j := map[string]any{"candidate_id": o.CandidateID, "kind": o.Kind, "payload_hash": canon.MustHash(o.Payload)}
	if o.Target != "" {
		j["target"] = o.Target
	}
	return j
}
