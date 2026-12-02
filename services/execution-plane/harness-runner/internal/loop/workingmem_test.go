package loop

import (
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
)

func TestWorkingMemoryCheckpointedAroundCompactionAndEnded(t *testing.T) {
	h := build(t, hopts{turns: []adapters.MockTurn{
		turn(write("src/auth/login.ts", good, "w1"), adapters.Event{Type: adapters.EvCompactionStarted}, adapters.Event{Type: adapters.EvCompactionComplete}),
		turn(claim("done")),
	}})
	wm := &clients.FakeWorkingMemory{}
	h.ctl.D.Svc.Memory = wm
	if r := h.run(t, 1); r.Outcome != ReadyForVerification {
		t.Fatalf("%s: %s", r.Outcome, r.Reason)
	}
	if len(wm.Checkpoints) != 1 || wm.Checkpoints[0].Label != "pre_compaction" || wm.Restores != 1 {
		t.Fatalf("checkpoint before / restore after compaction: %d %d", len(wm.Checkpoints), wm.Restores)
	}
	st := wm.Checkpoints[0].State.AsMap()
	if st["goal"] == nil || st["recent_tools"] == nil {
		t.Fatalf("working state: %v", st)
	}
	msg := h.exec.Inputs[1].Input.Message
	if !strings.Contains(msg, `<msn:context name="working_memory"`) || !strings.Contains(msg, "fs.write") {
		t.Fatalf("restored working memory handed back after compaction:\n%s", msg)
	}
	if len(wm.Ended) != 1 || wm.Ended[0] != h.contract.TaskId {
		t.Fatalf("EndWorking at task end: %v", wm.Ended)
	}
	if kinds(h.journal(t))[KWorkingMemory] != 2 {
		t.Fatal("checkpoint + restore journaled")
	}
}
