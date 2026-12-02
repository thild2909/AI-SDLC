package loop

import (
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"strings"
	"testing"
)

func TestCandidateOverlayAppliedToThisTaskOnly(t *testing.T) {
	o := &CandidateOverlay{CandidateID: "cand_7", Kind: "skill", Payload: map[string]any{"name": "auth-tests", "content": "Always test 401 paths first."}}
	h := build(t, hopts{turns: overlayTurns()})
	r, err := h.ctl.RunTask(t.Context(), TaskRequest{Contract: h.contract, FencingToken: 1, Attestation: h.att, Overlay: o})
	if err != nil || r.Outcome != ReadyForVerification {
		t.Fatalf("%+v %v", r, err)
	}
	sp := h.exec.Started[0].SystemPrompt
	if !strings.Contains(sp, `<msn:skill name="auth-tests" candidate="cand_7">`) || !strings.Contains(sp, "Always test 401 paths first.") {
		t.Fatalf("overlay in the system prompt:\n%s", sp)
	}
	if kinds(h.journal(t))[KCandidateOverlay] != 1 {
		t.Fatal("overlay journaled (candidate id + payload hash)")
	}
	// a second task without overlay is unaffected
	h2 := build(t, hopts{turns: overlayTurns()})
	h2.run(t, 1)
	if strings.Contains(h2.exec.Started[0].SystemPrompt, "msn:skill") {
		t.Fatal("overlay leaked into another task")
	}
}

func TestCandidateOverlayValidation(t *testing.T) {
	for _, o := range []*CandidateOverlay{
		{CandidateID: "c", Kind: "router_weights", Payload: map[string]any{"text": "x"}},
		{CandidateID: "", Kind: "prompt", Payload: map[string]any{"text": "x"}},
		{CandidateID: "c", Kind: "prompt", Payload: map[string]any{}},
		{CandidateID: "c", Kind: "skill", Payload: map[string]any{"name": "Bad Name", "text": "x"}},
	} {
		if o.Validate() == nil {
			t.Fatalf("must be refused: %+v", o)
		}
	}
	if (&CandidateOverlay{CandidateID: "c", Kind: "prompt", Payload: map[string]any{"system_append": "be terse"}}).Validate() != nil {
		t.Fatal("prompt overlay valid")
	}
}

func overlayTurns() []adapters.MockTurn {
	return []adapters.MockTurn{turn(write("src/auth/login.ts", good, "w1")), turn(claim("done"))}
}
