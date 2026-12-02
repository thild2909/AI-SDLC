package loop

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"testing"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/diff"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

// nativeWS is the fake workspace plus the file reading / listing a sandbox workspace offers.
type nativeWS struct {
	*fakeWorkspace
	tracked []string // files at the base commit (nil ⇒ the baseline keys)
}

func (w *nativeWS) ReadFile(_ context.Context, p string) ([]byte, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	c, ok := w.files[p]
	if !ok {
		return nil, herr.New(herr.NotFound, "%s", p)
	}
	return []byte(c), nil
}

func (w *nativeWS) ListFiles(_ context.Context, dir, suffix string) ([]string, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	var out []string
	for k := range w.files {
		if strings.HasPrefix(k, dir+"/") && !strings.Contains(k[len(dir)+1:], "/") && strings.HasSuffix(k, suffix) {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out, nil
}

func (w *nativeWS) TrackedFiles(context.Context, string) ([]string, error) {
	if w.tracked != nil {
		return w.tracked, nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	var out []string
	for k := range w.baseline {
		out = append(out, k)
	}
	return out, nil
}

func nativeHarness(t *testing.T, o hopts) (*harness, *nativeWS) {
	t.Helper()
	o.mock.ToolExecution = adapters.NativeHooked
	if o.ledger == nil && !o.noLedger {
		o.ledger = SessionLedger{}
	}
	h := build(t, o)
	ws := &nativeWS{fakeWorkspace: h.ws}
	h.ctl.D.Workspace = ws
	h.ctl.Cfg.TransientBackoff = 1 // no real sleeping in tests
	return h, ws
}

func TestRelativizeWorkdir(t *testing.T) {
	for in, want := range map[string]string{
		"mkdir -p /workspace/.msn && cat > /workspace/.msn/checks/t.json": "mkdir -p ./.msn && cat > ./.msn/checks/t.json",
		"cd /workspace && npm test":                                       "cd . && npm test",
		"ls '/workspace/src'":                                             "ls './src'",
		"echo x > /workspaces/a":                                          "echo x > /workspaces/a",
		"cat /x/workspace/a":                                              "cat /x/workspace/a",
		"rm -rf /workspace/../etc":                                        "rm -rf ./../etc",
		"npm --prefix=/workspace/app t":                                   "npm --prefix=./app t",
	} {
		if got := RelativizeWorkdir(in, "/workspace"); got != want {
			t.Errorf("%q → %q, want %q", in, got, want)
		}
	}
}

func TestNativeApprovalKeyIgnoresVolatileArgs(t *testing.T) {
	a := NativeApprovalKey("shell.exec", map[string]any{"command": "node -e 'x'", "description": "Run x"})
	b := NativeApprovalKey("shell.exec", map[string]any{"command": " node -e 'x' ", "description": "Run the x script", "timeout": 60000.0})
	if a != b {
		t.Fatal("a retried command with another description must match its approval")
	}
	if a == NativeApprovalKey("shell.exec", map[string]any{"command": "node -e 'y'"}) {
		t.Fatal("different commands must not share an approval")
	}
	w1 := NativeApprovalKey("fs.write", map[string]any{"file_path": "/workspace/a", "content": "1"})
	if w1 == NativeApprovalKey("fs.write", map[string]any{"file_path": "/workspace/a", "content": "2"}) {
		t.Fatal("write approvals cover the content")
	}
}

func TestProtectedPathsHookHarnessMetaAndGreenfield(t *testing.T) {
	reg := hooks.NewRegistry()
	RegisterDefaultHooks(reg)
	eng := hooks.NewEngine(reg, hooks.Standard)
	ct := &commonv1.TaskContract{TaskId: "t1", ProtectedPaths: []string{"tsconfig*.json", ".github/workflows/**"}, OwnershipPaths: []string{"src/**", "tsconfig.json"}}
	dispatch := func(p FileWritePayload) hooks.Result {
		p.Contract = ct
		return eng.Dispatch(context.Background(), hooks.Context{Event: hooks.FileBeforeWrite, TaskID: "t1", Payload: p})
	}
	if r := dispatch(FileWritePayload{Path: "/workspace/.msn/checks/t1.json"}); r.Blocked {
		t.Fatalf(".msn/ must be writable outside the ownership paths: %v", r.Reasons)
	}
	if r := dispatch(FileWritePayload{Path: "lib/x.ts"}); !r.Blocked {
		t.Fatal("ownership still applies outside .msn/")
	}
	// nil Protected ⇒ the contract's globs (fail closed); computed list without tsconfig ⇒ creating it is allowed
	if r := dispatch(FileWritePayload{Path: "tsconfig.json"}); !r.Blocked {
		t.Fatal("without the effective list the protected globs apply")
	}
	if r := dispatch(FileWritePayload{Path: "tsconfig.json", Protected: []string{}}); r.Blocked {
		t.Fatalf("a protected config that does not exist at the base commit may be created: %v", r.Reasons)
	}
	if r := dispatch(FileWritePayload{Path: "tsconfig.json", Protected: []string{"/tsconfig.json"}}); !r.Blocked {
		t.Fatal("an existing protected file stays protected")
	}
}

func TestScanDiffCreatedProtectedFileIsNotTampering(t *testing.T) {
	c := &commonv1.TaskContract{ProtectedPaths: []string{"tsconfig*.json"}}
	added := diff.Diff{Files: []diff.FileDiff{{Path: "tsconfig.json", Status: "added", AddedLines: []string{"{}"}}}}
	for _, b := range ScanDiff(c, added) {
		if b.Kind == "protected_path" {
			t.Fatal("created protected config flagged")
		}
	}
	mod := diff.Diff{Files: []diff.FileDiff{{Path: "tsconfig.json", Status: "modified", AddedLines: []string{"{}"}}}}
	if bs := ScanDiff(c, mod); len(bs) == 0 || bs[0].Kind != "protected_path" {
		t.Fatalf("modified protected config must be flagged: %v", bs)
	}
}

func TestEnsureProtectedOnlyExistingFiles(t *testing.T) {
	h, ws := nativeHarness(t, hopts{turns: []adapters.MockTurn{turn(text("hi"))}})
	ws.tracked = []string{"src/auth/login.ts", "packages/a/tsconfig.json", ".github/workflows/ci.yml"}
	s := &Session{Contract: h.contract}
	got := h.ctl.ensureProtected(context.Background(), s)
	sort.Strings(got)
	if strings.Join(got, ",") != "/.github/workflows/ci.yml,/packages/a/tsconfig.json" {
		t.Fatalf("effective protected paths: %v", got)
	}
}

// required checks of the default contract: api:AC-1, lint, typecheck, unit, unit:AC-1, unit:AC-2
func allChecks(cmd string) string {
	m := map[string]string{}
	for _, id := range []string{"api:AC-1", "lint", "typecheck", "unit", "unit:AC-1", "unit:AC-2"} {
		m[id] = cmd
	}
	b, _ := json.Marshal(m)
	return string(b)
}

func TestNativeDeclaredChecksFailureCarriesOutputAndTripsNoBreaker(t *testing.T) {
	h, ws := nativeHarness(t, hopts{turns: []adapters.MockTurn{turn(claim("done")), turn(text("fixing"))}})
	ws.apply("src/auth/login.ts", good)
	ws.apply(TaskChecksManifest(h.contract.TaskId), allChecks("npm test"))
	h.tools.handlers["test.run"] = func(r ToolRequest) ToolResult {
		return ToolResult{OK: false, ErrorCode: herr.UpstreamBroken, Message: "exit code 1", Items: []map[string]any{{"exit_code": 1, "stderr": "AssertionError: expected 401", "stdout": ""}}}
	}
	h.run(t, 1)
	var details []string
	for _, e := range h.journal(t) {
		if e.Kind == state.KCompletionReject {
			for _, b := range e.Map()["blockers"].([]any) {
				bm := b.(map[string]any)
				details = append(details, bm["kind"].(string)+"|"+bm["detail"].(string))
			}
		}
		if e.Kind == state.KBreakerTripped && strings.Contains(string(e.Payload), "failing_check_streak") {
			t.Fatal("one claim with six failing declared checks must not trip the failing-check breaker")
		}
	}
	joined := strings.Join(details, "\n")
	if !strings.Contains(joined, "check_failed|required check lint failed") || !strings.Contains(joined, "AssertionError: expected 401") {
		t.Fatalf("declared check failures must carry their output:\n%s", joined)
	}
	if strings.Contains(joined, "check_failed|required check lint failed\n") || strings.Count(joined, "required check lint") != 1 {
		t.Fatalf("guard duplicates of declared check blockers must be dropped:\n%s", joined)
	}
	if h.tools.count("test.run") != 6 {
		t.Fatalf("declared checks run: %d", h.tools.count("test.run"))
	}
}

func TestNativeDeclaredChecksPassReadyForVerification(t *testing.T) {
	h, ws := nativeHarness(t, hopts{turns: []adapters.MockTurn{turn(claim("done"))}})
	ws.apply("src/auth/login.ts", good)
	ws.apply(ChecksManifest, allChecks("npm test"))
	r := h.run(t, 1)
	if r.Outcome != ReadyForVerification {
		t.Fatalf("%+v", r)
	}
}

func TestNativeMissingManifestIsExplained(t *testing.T) {
	h, ws := nativeHarness(t, hopts{turns: []adapters.MockTurn{turn(claim("done")), turn(text("ok"))}})
	ws.apply("src/auth/login.ts", good)
	h.run(t, 1)
	found := false
	for _, e := range h.journal(t) {
		if e.Kind == state.KCompletionReject && strings.Contains(string(e.Payload), ".msn/checks/t_101.json") {
			found = true
		}
	}
	if !found {
		t.Fatal("the rejection must name the task's manifest path")
	}
	if !strings.Contains(h.exec.Inputs[1].Input.Message, ".msn/checks/t_101.json") {
		t.Fatalf("repair feedback must explain the manifest: %s", h.exec.Inputs[1].Input.Message)
	}
	if h.attr.Count() != 0 {
		t.Fatal("deterministic blockers (missing manifest) are attributed by the harness, not the attributor")
	}
}

func TestNativeReadOnlyRoleWaivesUndeclaredChecks(t *testing.T) {
	c := makeContract(t, contractOpts{role: commonv1.AgentRole_AGENT_ROLE_VERIFIER, allowed: []string{"fs.read", "test.run", "git.read"}})
	h, ws := nativeHarness(t, hopts{contract: c, turns: []adapters.MockTurn{turn(claim("verified"))}})
	m, _ := json.Marshal(map[string]string{"lint": "npx eslint .", "unit": "npm test"})
	ws.apply(".msn/checks/t_upstream.json", string(m))
	r := h.run(t, 1)
	if r.Outcome != ReadyForVerification {
		t.Fatalf("undeclared checks of a read-only role are warnings: %+v", r)
	}
	if h.tools.count("test.run") != 2 {
		t.Fatalf("the upstream manifest's checks must run: %d", h.tools.count("test.run"))
	}
}

func TestNativeBriefTellsManifestAndMarker(t *testing.T) {
	h, _ := nativeHarness(t, hopts{turns: []adapters.MockTurn{turn(text("hi"))}})
	h.run(t, 1)
	brief := h.exec.Inputs[0].Input.Message
	for _, want := range []string{".msn/checks/t_101.json", "Write tool", "unit:AC-1", "<msn:completion>{", "check.run tool"} {
		has := strings.Contains(brief, want)
		if want == "check.run tool" {
			has = !has
		}
		if !has {
			t.Fatalf("brief (%q):\n%s", want, brief)
		}
	}
}

func TestNativeInvalidMarkerIsFedBack(t *testing.T) {
	h, _ := nativeHarness(t, hopts{turns: []adapters.MockTurn{
		turn(adapters.Event{Type: adapters.EvCompletionInvalid, Message: "invalid JSON: x"}), turn(text("ok"))}})
	h.run(t, 1)
	if len(h.exec.Inputs) < 2 || !strings.Contains(h.exec.Inputs[1].Input.Message, "could not be parsed") {
		t.Fatal("an unparseable marker must be reported to the agent")
	}
}

func TestNativeTransientErrorRetriedWithoutAttribution(t *testing.T) {
	h, ws := nativeHarness(t, hopts{turns: []adapters.MockTurn{
		turn(adapters.Ev.Error("RATE_LIMITED", "429 from gateway", true)), turn(claim("done"))}})
	ws.apply("src/auth/login.ts", good)
	ws.apply(ChecksManifest, allChecks("npm test"))
	r := h.run(t, 1)
	if r.Outcome != ReadyForVerification || r.Attempts != 0 || h.attr.Count() != 0 {
		t.Fatalf("transient errors are retried without attribution: %+v attr=%d", r, h.attr.Count())
	}
	if !strings.Contains(h.exec.Inputs[1].Input.Message, "transient upstream error") {
		t.Fatal(h.exec.Inputs[1].Input.Message)
	}
}

func TestNativeHookAllowAfterApprovalIsNoBreach(t *testing.T) {
	h, _ := nativeHarness(t, hopts{turns: []adapters.MockTurn{turn(text("x"))}})
	s := &Session{Contract: h.contract, St: &LoopState{PendingApprovals: map[string]string{}, Checks: map[string]string{}}, Ctl: NewControl(),
		Budget: NewBudget(BudgetLimits{}, h.clock.Now(), 0.8)}
	j, err := h.ctl.D.State.Open(context.Background(), tenant, h.contract.TaskId, "ar_x", 1)
	if err != nil {
		t.Fatal(err)
	}
	s.J = j
	args := map[string]any{"command": "ls src", "description": "list"}
	key := NativeApprovalKey("shell.exec", args)
	s.St.PendingApprovals[key] = "inbox_1" // approved while the session was paused
	if r := h.ctl.NativeHook(context.Background(), s, hooks.WireRequest{ToolName: "Bash", ToolInput: args, Events: []hooks.Event{hooks.ToolBefore}}); r.Verdict != hooks.Allow {
		t.Fatalf("%+v", r)
	}
	if s.St.ApprovedNative[key] != 1 {
		t.Fatal("an approval consumed by the hook must be credited for the post-turn audit")
	}
}
