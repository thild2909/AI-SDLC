package loop

import (
	"context"
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

func runWith(t *testing.T, req TaskRequest) (*harness, Result) {
	t.Helper()
	h := build(t, hopts{turns: []adapters.MockTurn{{Events: []adapters.Event{claim("done")}}}, mock: adapters.MockOptions{OnExhausted: "repeat_last"}})
	req.Contract, req.FencingToken, req.Attestation = h.contract, 1, h.att
	r, err := h.ctl.RunTask(context.Background(), req)
	if err != nil {
		t.Fatalf("RunTask: %v", err)
	}
	return h, r
}

func shadowEntries(h *harness, t *testing.T) []state.JournalEntry {
	var out []state.JournalEntry
	for _, e := range h.journal(t) {
		if e.Kind == state.KMemoryRetrieved && strings.Contains(string(e.Payload), `"mode":"shadow"`) {
			out = append(out, e)
		}
	}
	return out
}

func TestMemoryModeOffAndShadowKeepMemoryFromTheAgent(t *testing.T) {
	for _, mode := range []string{MemoryOff, MemoryShadow} {
		h, _ := runWith(t, TaskRequest{MemoryMode: mode})
		brief := h.exec.Inputs[0].Input.Message
		if strings.Contains(brief, "auth lives in src/auth") || strings.Contains(brief, `<msn:context name="memory"`) {
			t.Fatalf("%s: memory reached the agent:\n%s", mode, brief)
		}
		sh := shadowEntries(h, t)
		if mode == MemoryShadow && (len(sh) == 0 || !strings.Contains(string(sh[0].Payload), "mem_ctx_1")) {
			t.Fatalf("shadow: retrieved memories must be journaled: %+v", sh)
		}
		if mode == MemoryOff && len(sh) != 0 {
			t.Fatalf("off: nothing journaled as shadow: %+v", sh)
		}
	}
	h, _ := runWith(t, TaskRequest{})
	if !strings.Contains(h.exec.Inputs[0].Input.Message, "auth lives in src/auth") {
		t.Fatal("default mode delivers memory")
	}
}

func TestModelPinRoutesThePinnedModel(t *testing.T) {
	h, _ := runWith(t, TaskRequest{Pin: &router.Pin{Tier: router.Frontier}})
	if h.exec.Started[0].Model != "mock-frontier" {
		t.Fatalf("pinned model not used: %s", h.exec.Started[0].Model)
	}
}
