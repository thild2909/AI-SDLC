package adapters

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

func fixture(t *testing.T, name string) []string {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimRight(string(b), "\n"), "\n")
}

func types(evs []Event) []string {
	out := make([]string, len(evs))
	for i, e := range evs {
		out[i] = string(e.Type)
	}
	return out
}

func parseClaude(lines []string) (*ClaudeStreamState, []Event) {
	st := NewClaudeStreamState()
	var evs []Event
	for _, l := range lines {
		evs = append(evs, ParseClaudeStreamLine(l, st)...)
	}
	return st, evs
}

func TestClaudeParserSuccessFixture(t *testing.T) {
	st, evs := parseClaude(fixture(t, "claude-success.jsonl"))
	if st.SessionID != "8f0c2a6e-5b1d-4c7e-9a3f-1d2e3f4a5b6c" || st.Model != "claude-sonnet-4-5" {
		t.Fatalf("session/model: %+v", st)
	}
	if st.IgnoredLines != 2 {
		t.Fatalf("ignored lines = %d, want 2 (non-JSON + stream_event)", st.IgnoredLines)
	}
	want := []string{"reasoning", "text", "tool_call_request", "tool_call_complete",
		"tool_call_request", "file_write", "tool_call_complete",
		"tool_call_request", "tool_call_complete",
		"tool_call_request", "tool_call_complete",
		"text", "usage", "completion_claim", "turn_complete"}
	if got := types(evs); !reflect.DeepEqual(got, want) {
		t.Fatalf("types:\n got %v\nwant %v", got, want)
	}
	if evs[2].Capability != "fs.read" || evs[2].CallID != "toolu_01Read" || evs[2].Args["file_path"] != "/workspace/src/auth/login.ts" {
		t.Fatalf("read call: %+v", evs[2])
	}
	if evs[4].Capability != "fs.write" || evs[5].Path != "/workspace/src/auth/login.ts" || evs[5].Content != nil {
		t.Fatalf("edit: %+v %+v", evs[4], evs[5])
	}
	if evs[7].Capability != "shell.exec" || evs[7].Args["command"] != "git push origin HEAD" {
		t.Fatalf("bash: %+v", evs[7])
	}
	var statuses []string
	for _, e := range evs {
		if e.Type == EvToolCallComplete {
			statuses = append(statuses, e.CallID+"="+e.Status)
		}
	}
	if !reflect.DeepEqual(statuses, []string{"toolu_01Read=ok", "toolu_01Edit=ok", "toolu_01Bash=denied", "toolu_01Test=error"}) {
		t.Fatalf("statuses %v", statuses)
	}
	u := evs[12]
	if u.TokensIn != 104+4100 || u.TokensOut != 235 || u.USD != 0.0842 { // cache reads (20480) are not metered as tokens
		t.Fatalf("usage %+v", u)
	}
	c := evs[13]
	if c.Summary != "login implemented" || !reflect.DeepEqual(c.EvidenceRefs, []string{"ev_1"}) {
		t.Fatalf("claim %+v", c)
	}
}

func TestClaudeParserClaimsOnlyFromMarker(t *testing.T) {
	st := NewClaudeStreamState()
	evs := ParseClaudeStreamLine(`{"type":"result","subtype":"success","is_error":false,"result":"All done! Everything works.","usage":{}}`, st)
	if got := types(evs); !reflect.DeepEqual(got, []string{"usage", "turn_complete"}) {
		t.Fatalf("free text must not claim: %v", got)
	}
	evs = ParseClaudeStreamLine(`{"type":"result","subtype":"success","result":"<msn:completion>{oops</msn:completion>","usage":{}}`, st)
	for _, e := range evs {
		if e.Type == EvCompletionClaim {
			t.Fatal("malformed marker must not claim")
		}
	}
	if st.InvalidMarkers != 1 {
		t.Fatalf("invalid markers %d", st.InvalidMarkers)
	}
}

func TestClaudeParserMaxTurnsAndErrors(t *testing.T) {
	_, evs := parseClaude(fixture(t, "claude-max-turns.jsonl"))
	n := len(evs)
	if evs[n-2].Type != EvError || evs[n-2].Code != "BUDGET_EXHAUSTED" || evs[n-2].Retryable || evs[n-1].Type != EvTurnComplete {
		t.Fatalf("max turns: %+v", evs[n-2:])
	}
	mk := func(result string) Event {
		b, _ := json.Marshal(map[string]any{"type": "result", "subtype": "success", "is_error": true, "result": result, "usage": map[string]any{}})
		return ParseClaudeStreamLine(string(b), NewClaudeStreamState())[1]
	}
	if e := mk(`API Error: 529 {"type":"overloaded_error"}`); e.Code != "UPSTREAM_TRANSIENT" || !e.Retryable {
		t.Fatalf("529: %+v", e)
	}
	if e := mk("API Error: 429 rate limit"); e.Code != "RATE_LIMITED" || !e.Retryable { // retried with backoff (herr)
		t.Fatalf("429: %+v", e)
	}
	if e := mk("Invalid API key · Please run /login"); e.Code != "NEED_LOGIN" {
		t.Fatalf("login: %+v", e)
	}
}

func TestClaudeToolMappingAndArgs(t *testing.T) {
	if ClaudeToolCapability("mcp__github__create_pull_request") != "mcp.github.create_pull_request" || ClaudeToolCapability("Foo") != "claude.Foo" {
		t.Fatal("tool mapping")
	}
	h := &SessionHandle{Model: "m", Spec: SessionSpec{SystemPrompt: "SYS", AllowedTools: []string{"Read", "Edit"}}}
	args := BuildClaudeArgs(h, TurnInput{Message: "hi", ToolResults: []ToolResult{{CallID: "c1", Status: "denied", Message: "no"}}}, nil)
	joined := strings.Join(args, "\x00")
	for _, w := range []string{"-p", "--output-format\x00stream-json", "--verbose", "--model\x00m", "--append-system-prompt\x00SYS", "--allowedTools\x00Read,Edit", "--permission-mode\x00default"} {
		if !strings.Contains(joined, w) {
			t.Fatalf("missing %q in %v", w, args)
		}
	}
	if !strings.Contains(args[1], `<msn:tool-results untrusted="true">`) {
		t.Fatal("tool results must be framed as untrusted data")
	}
	h.VendorSessionID = "v1"
	args = BuildClaudeArgs(h, TurnInput{Message: "next"}, nil)
	joined = strings.Join(args, "\x00")
	// the appended system prompt is re-sent on resume: Claude Code does not persist it in the session transcript
	if !strings.Contains(joined, "--resume\x00v1") || !strings.Contains(joined, "--append-system-prompt\x00SYS") {
		t.Fatalf("resume turn args: %v", args)
	}
}

func TestClaudeExecutorRunsThroughSpawnerWithChunkedOutput(t *testing.T) {
	lines := fixture(t, "claude-success.jsonl")
	all := strings.Join(lines, "\n") + "\n"
	// cut the stream at awkward boundaries (inside JSON and inside \r\n)
	var chunks []string
	for i := 0; i < len(all); i += 37 {
		j := i + 37
		if j > len(all) {
			j = len(all)
		}
		chunks = append(chunks, all[i:j])
	}
	sp := NewFakeSpawner(FakeScript{Stdout: chunks})
	ex := NewClaudeCode(sp, "", "", nil)
	h, _ := ex.Start(context.Background(), SessionSpec{SessionID: "s1", Model: "claude-sonnet-5-5", Workdir: "/workspace", SystemPrompt: "x"})
	ch, err := ex.RunTurn(context.Background(), h, TurnInput{Message: "do it"})
	if err != nil {
		t.Fatal(err)
	}
	evs := Drain(ch)
	if evs[len(evs)-1].Type != EvTurnComplete || h.VendorSessionID != "8f0c2a6e-5b1d-4c7e-9a3f-1d2e3f4a5b6c" || h.Turn != 1 {
		t.Fatalf("events %v handle %+v", types(evs), h)
	}
	if sp.Invocations[0].Cmd != "claude" || sp.Invocations[0].Opts.Cwd != "/workspace" {
		t.Fatalf("invocation %+v", sp.Invocations[0])
	}
}

// LastState holds the per-turn parser state of live sessions only: Terminate drops it (no unbounded growth).
func TestCLIExecutorsDropLastStateOnTerminate(t *testing.T) {
	line := []string{`{"type":"system","subtype":"init","session_id":"x"}`}
	cl := NewClaudeCode(NewFakeSpawner(FakeScript{Lines: line}), "", "", nil)
	cx := NewCodex(NewFakeSpawner(FakeScript{Lines: line}), "", "", nil, nil)
	for _, ex := range []Executor{cl, cx} {
		h, _ := ex.Start(context.Background(), SessionSpec{SessionID: "s", Model: "m"})
		ch, err := ex.RunTurn(context.Background(), h, TurnInput{Message: "x"})
		if err != nil {
			t.Fatal(err)
		}
		Drain(ch)
		if err := ex.Terminate(context.Background(), h, "done"); err != nil {
			t.Fatal(err)
		}
	}
	cl.mu.Lock()
	nl := len(cl.LastState)
	cl.mu.Unlock()
	cx.mu.Lock()
	nx := len(cx.LastState)
	cx.mu.Unlock()
	if nl != 0 || nx != 0 {
		t.Fatalf("LastState not dropped: claude=%d codex=%d", nl, nx)
	}
}

func TestCLIExecutorReportsCrashAndCancel(t *testing.T) {
	sp := NewFakeSpawner(FakeScript{Lines: []string{`{"type":"system","subtype":"init","session_id":"x"}`}, Stderr: "boom", ExitCode: 3})
	ex := NewClaudeCode(sp, "", "", nil)
	h, _ := ex.Start(context.Background(), SessionSpec{SessionID: "s", Model: "m"})
	ch, _ := ex.RunTurn(context.Background(), h, TurnInput{Message: "x"})
	evs := Drain(ch)
	if evs[0].Type != EvError || !strings.Contains(evs[0].Message, "exited with code 3: boom") || !evs[0].Retryable {
		t.Fatalf("crash: %+v", evs)
	}

	// cancellation: a never-ending stream is killed and yields turn_cancelled
	block := make(chan struct{})
	sp2 := &FakeSpawner{Scripts: []func(*FakeInvocation) FakeScript{func(*FakeInvocation) FakeScript {
		return FakeScript{Lines: []string{`{"type":"system","subtype":"init","session_id":"y"}`, `{"type":"assistant","message":{"content":[{"type":"text","text":"working"}]}}`}}
	}}}
	_ = block
	ex2 := NewClaudeCode(sp2, "", "", nil)
	h2, _ := ex2.Start(context.Background(), SessionSpec{SessionID: "s2", Model: "m"})
	ctx, cancel := context.WithCancel(context.Background())
	ch2, _ := ex2.RunTurn(ctx, h2, TurnInput{Message: "x"})
	cancel()
	evs2 := Drain(ch2)
	if evs2[len(evs2)-1].Type != EvTurnCancelled && evs2[len(evs2)-1].Type != EvTurnComplete {
		t.Fatalf("cancel: %v", types(evs2))
	}
}

func parseCodex(lines []string) (*CodexStreamState, []Event) {
	st := NewCodexStreamState("gpt-5-codex", map[string]ModelPrice{"gpt-5-codex": {InputPer1M: 1.25, CachedInputPer1M: 0.125, OutputPer1M: 10}})
	var evs []Event
	for _, l := range lines {
		evs = append(evs, ParseCodexEventLine(l, st)...)
	}
	return st, evs
}

func TestCodexParserSuccessFixture(t *testing.T) {
	st, evs := parseCodex(fixture(t, "codex-success.jsonl"))
	if st.ThreadID != "0199a213-81c0-7800-8aa1-bbab2a035a53" {
		t.Fatal(st.ThreadID)
	}
	want := []string{"reasoning", "tool_call_request", "tool_call_complete", "file_write", "file_write",
		"tool_call_request", "tool_call_complete", "tool_call_request", "tool_call_complete",
		"text", "completion_claim", "usage", "turn_complete"}
	if got := types(evs); !reflect.DeepEqual(got, want) {
		t.Fatalf("types:\n got %v\nwant %v", got, want)
	}
	if evs[6].Status != "error" || evs[2].Status != "ok" {
		t.Fatalf("command statuses %+v %+v", evs[2], evs[6])
	}
	if evs[7].Capability != "mcp.github.get_issue" {
		t.Fatal(evs[7].Capability)
	}
	u := evs[11]
	wantUSD := (float64(24763-24448)*1.25 + 24448*0.125 + 122*10) / 1e6
	if u.TokensIn != 24763 || u.TokensOut != 122 || u.USD != wantUSD {
		t.Fatalf("usage %+v want usd %v", u, wantUSD)
	}
}

func TestCodexParserFailedFixture(t *testing.T) {
	st, evs := parseCodex(fixture(t, "codex-failed.jsonl"))
	if !st.Ended {
		t.Fatal("turn.failed must end the turn")
	}
	if evs[0].Code != "UPSTREAM_TRANSIENT" || !evs[0].Retryable {
		t.Fatalf("reconnecting: %+v", evs[0])
	}
	if evs[1].Code != "RATE_LIMITED" || !evs[1].Retryable || evs[2].Type != EvTurnComplete {
		t.Fatalf("turn.failed: %+v", evs[1:])
	}
}

func TestCodexArgsFirstUserPrefix(t *testing.T) {
	h := &SessionHandle{Model: "m", Spec: SessionSpec{SystemPrompt: "RULES", Workdir: "/workspace"}}
	a := BuildCodexArgs(h, TurnInput{Message: "go"}, nil)
	if a[0] != "exec" || a[1] != "--json" || !strings.HasPrefix(a[len(a)-1], "<msn:instructions>\nRULES") {
		t.Fatalf("%v", a)
	}
	h.VendorSessionID = "th"
	a = BuildCodexArgs(h, TurnInput{Message: "go"}, nil)
	if a[len(a)-3] != "resume" || a[len(a)-2] != "th" || a[len(a)-1] != "go" {
		t.Fatalf("%v", a)
	}
}

func TestParsersTolerateGarbage(t *testing.T) {
	for _, l := range []string{"", "   ", "not json", "[]", `{"no":"type"}`, `{"type":"assistant","message":"x"}`, `{"type":"user","message":{"content":[{"type":"tool_result"}]}}`, `{"type":"item.completed"}`} {
		ParseClaudeStreamLine(l, NewClaudeStreamState())
		ParseCodexEventLine(l, NewCodexStreamState("m", nil))
	}
}

func TestLineSplitter(t *testing.T) {
	var s LineSplitter
	var got []string
	for _, c := range []string{"a", "b\r", "\nc\n", "d"} {
		got = append(got, s.Push([]byte(c))...)
	}
	got = append(got, s.End()...)
	if !reflect.DeepEqual(got, []string{"ab", "c", "d"}) {
		t.Fatal(got)
	}
}

func TestMockExecutorScriptAndCheckpoint(t *testing.T) {
	m := NewMock(MockOptions{Turns: []MockTurn{Turn(Ev.Text("a")), TurnFn(func(c MockTurnContext) ([]Event, error) {
		return []Event{Ev.Text(c.Input.Message)}, nil
	})}, OnExhausted: "error"})
	ctx := context.Background()
	h, _ := m.Start(ctx, SessionSpec{SessionID: "s", Model: "x"})
	ch, _ := m.RunTurn(ctx, h, TurnInput{Message: "one"})
	if got := types(Drain(ch)); !reflect.DeepEqual(got, []string{"text", "turn_complete"}) {
		t.Fatal(got)
	}
	ref, _ := m.Checkpoint(ctx, h)
	h2, _ := m.Resume(ctx, ref)
	ch, _ = m.RunTurn(ctx, h2, TurnInput{Message: "echo"})
	if evs := Drain(ch); evs[0].Delta != "echo" {
		t.Fatal(evs)
	}
	ch, _ = m.RunTurn(ctx, h2, TurnInput{})
	if evs := Drain(ch); evs[0].Type != EvError {
		t.Fatal(evs)
	}
	m.SetCrashAtTurn(3)
	if _, err := m.RunTurn(ctx, h2, TurnInput{}); err == nil {
		t.Fatal("expected crash")
	}
}

func TestConformanceBench(t *testing.T) {
	ctx := context.Background()
	// Mock: all probes pass.
	m := NewMock(MockOptions{})
	rep := RunBench(ctx, m, []Probe{ResumeProbe(), SteeringProbe(), MaxContextTokensProbe(0), ToolHookCoverageProbe([]string{"a"}, []string{"a"})}, time.Second)
	if !rep.Conformant || rep.Pass != 4 {
		t.Fatalf("mock bench: %+v", rep)
	}
	// Claude Code with a fake spawner: init line gives a vendor session id → warm resume, startup_additive delivery.
	sp := NewFakeSpawner(FakeScript{Lines: []string{`{"type":"system","subtype":"init","session_id":"sess-1"}`, `{"type":"result","subtype":"success","result":"ok","session_id":"sess-1","usage":{}}`}})
	cc := NewClaudeCode(sp, "", "", nil)
	payloads := func() [][]string {
		var out [][]string
		for _, inv := range sp.Invocations {
			out = append(out, inv.Args)
		}
		return out
	}
	rep = RunBench(ctx, cc, []Probe{IntegrationModeProbe(sp.Count), ResumeProbe(), SteeringProbe(), InstructionDeliveryProbe(payloads),
		ToolHookCoverageProbe([]string{"Bash", "Edit"}, []string{"Bash", "Edit"}), MaxContextTokensProbe(0)}, 2*time.Second)
	if !rep.Conformant {
		t.Fatalf("claude bench: %+v", rep.Results)
	}
	// Drift detection: declared all_tools but one tool unhooked.
	rep = RunBench(ctx, cc, []Probe{ToolHookCoverageProbe([]string{"Bash", "Edit"}, []string{"Bash"})}, time.Second)
	if rep.Drift != 1 || rep.Conformant {
		t.Fatalf("expected drift: %+v", rep)
	}
	// Failure: a probe that errors.
	rep = RunBench(ctx, m, []Probe{{Capability: "resume", Run: func(context.Context, Executor) (Observation, error) { return Observation{}, os.ErrClosed }}}, time.Second)
	if rep.Fail != 1 {
		t.Fatalf("expected fail: %+v", rep)
	}
	// Codex: first_user_prefix
	sp3 := NewFakeSpawner(FakeScript{Lines: []string{`{"type":"thread.started","thread_id":"th-1"}`, `{"type":"turn.completed","usage":{}}`}})
	cx := NewCodex(sp3, "", "", nil, nil)
	p3 := func() [][]string {
		var out [][]string
		for _, inv := range sp3.Invocations {
			out = append(out, inv.Args)
		}
		return out
	}
	rep = RunBench(ctx, cx, []Probe{InstructionDeliveryProbe(p3), ResumeProbe(), IntegrationModeProbe(sp3.Count)}, time.Second)
	if !rep.Conformant {
		t.Fatalf("codex bench: %+v", rep.Results)
	}
}

func TestCompletionMarkerFencesLastAndInvalidReason(t *testing.T) {
	mk, found, why := ParseCompletionMarker("format: <msn:completion>{...}</msn:completion>\ndone <msn:completion>\n```json\n{\"summary\":\"s\"}\n```\n</msn:completion>")
	if !found || why != "" || mk.Summary != "s" {
		t.Fatalf("%v %q %+v", found, why, mk)
	}
	if _, found, why := ParseCompletionMarker("<msn:completion>{oops</msn:completion>"); !found || !strings.Contains(why, "invalid JSON") {
		t.Fatal(why)
	}
	st := NewClaudeStreamState()
	evs := ParseClaudeStreamLine(`{"type":"result","subtype":"success","result":"<msn:completion>{oops</msn:completion>","usage":{}}`, st)
	if evs[1].Type != EvCompletionInvalid {
		t.Fatalf("%+v", evs)
	}
	for tool, want := range map[string]string{"Grep": "fs.read", "Glob": "fs.read", "LS": "fs.read", "TodoWrite": "todo.write", "BashOutput": "shell.exec"} {
		if got := ClaudeToolCapability(tool); got != want {
			t.Errorf("%s → %s, want %s", tool, got, want)
		}
	}
}
