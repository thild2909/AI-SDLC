package loop

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

type fakePerfExec struct {
	calls [][]string
	err   error
}

func (f *fakePerfExec) Exec(_ context.Context, _ string, argv []string, _ sandbox.ExecOptions) (sandbox.ExecResult, error) {
	f.calls = append(f.calls, argv)
	return sandbox.ExecResult{}, f.err
}

func perfManifest() string {
	m := map[string]any{}
	_ = json.Unmarshal([]byte(allChecks("npm test")), &m)
	m["api:AC-1"] = map[string]any{"kind": "perf", "script": "perf/login.js", "p95_ms": 500, "max_error_rate": 0.01}
	b, _ := json.Marshal(m)
	return string(b)
}

func TestParseManifestKeepsPerfEntries(t *testing.T) {
	m, err := parseManifest([]byte(`{"lint": "npx eslint .", "load": {"kind": "perf", "script": "perf/x.js", "p95_ms": 500, "max_error_rate": 0.01},
		"bad": {"kind": "perf", "script": "../../etc/passwd"}, "other": {"kind": "nope"}, "n": 3}`))
	if err != nil || m.Commands["lint"] != "npx eslint ." || m.Perf["load"].Script != "perf/x.js" || m.Invalid["bad"] == "" || len(m.Perf) != 1 || len(m.Commands) != 1 {
		t.Fatalf("%+v %v", m, err)
	}
}

func TestDeclaredPerfCheckRunsInSandboxAndRecordsEvidence(t *testing.T) {
	h, ws := nativeHarness(t, hopts{turns: []adapters.MockTurn{turn(claim("done")), turn(text("looking"))}})
	ws.apply("src/auth/login.ts", good)
	ws.apply(TaskChecksManifest(h.contract.TaskId), perfManifest())
	px := &fakePerfExec{err: errors.New("k6: not found")}
	h.ctl.D.PerfExec = px
	h.run(t, 1)
	if len(px.calls) == 0 || px.calls[0][0] != "k6" {
		t.Fatalf("perf check must run k6 in the sandbox: %v", px.calls)
	}
	if h.tools.count("test.run") != 5 {
		t.Fatalf("the perf check is not a shell check: %d shell runs", h.tools.count("test.run"))
	}
	if !contains(h.evidence.Kinds(), "perf") {
		t.Fatal("perf evidence must be recorded")
	}
	var joined string
	for _, e := range h.journal(t) {
		if e.Kind == state.KCompletionReject {
			joined += string(e.Payload)
		}
	}
	if !strings.Contains(joined, "required perf check api:AC-1") || !strings.Contains(joined, "did not run") {
		t.Fatalf("a perf check that produced no result is a not_run blocker: %s", joined)
	}
}

func TestDeclaredPerfCheckWithoutExecutorIsNotRun(t *testing.T) {
	h, ws := nativeHarness(t, hopts{turns: []adapters.MockTurn{turn(claim("done")), turn(text("ok"))}})
	ws.apply("src/auth/login.ts", good)
	ws.apply(TaskChecksManifest(h.contract.TaskId), perfManifest())
	if r := h.run(t, 1); r.Outcome == ReadyForVerification {
		t.Fatal("an unrunnable required perf check must block the claim")
	}
}
