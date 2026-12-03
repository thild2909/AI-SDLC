package loop

import (
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
)

func readCall(path string) adapters.Event {
	return adapters.Event{Type: adapters.EvToolCallRequest, Capability: "fs.read", Args: map[string]any{"path": path}}
}

// A read-only task (threat model, analysis) never changes the workspace: the stall breaker must see NEW distinct tool
// calls as progress, but still trip when the agent repeats itself or does nothing.
func TestReadOnlyProgressFingerprint(t *testing.T) {
	st := &LoopState{}
	a := st.readOnlyProgress([]adapters.Event{readCall("a.go")})
	b := st.readOnlyProgress([]adapters.Event{readCall("b.go")})
	if a == b {
		t.Fatalf("a new distinct read must change the progress signature: %q", a)
	}
	if c := st.readOnlyProgress([]adapters.Event{readCall("a.go"), readCall("b.go")}); c != b {
		t.Fatalf("repeated reads are no progress: %q vs %q", c, b)
	}
	if d := st.readOnlyProgress(nil); d != b {
		t.Fatalf("an idle turn is no progress: %q vs %q", d, b)
	}

	br := &Breakers{Cfg: BreakerConfig{StallTurns: 3}}
	for i, p := range []string{"1.go", "2.go", "3.go", "4.go", "5.go"} {
		if trip := br.ObserveTurn(nil, "ws|"+st.readOnlyProgress([]adapters.Event{readCall(p)})); trip != nil {
			t.Fatalf("turn %d: reading new files tripped %v", i, trip)
		}
	}
	var trip *BreakerTrip
	for i := 0; i < 4 && trip == nil; i++ {
		trip = br.ObserveTurn([]adapters.Event{readCall("1.go")}, "ws|"+st.readOnlyProgress([]adapters.Event{readCall("1.go")}))
	}
	if trip == nil || trip.Kind != "stall" {
		t.Fatalf("repeating the same read must still stall, got %v", trip)
	}
}
