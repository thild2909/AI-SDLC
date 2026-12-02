package hooks

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func reg(id string, ev Event, fm FailMode, p Profile, h Handler) Registration {
	return Registration{ID: id, Version: "1", Events: []Event{ev}, FailMode: fm, Profile: p, Owner: "test", Timeout: 200 * time.Millisecond, Handler: h}
}

func allowH(context.Context, Context) (Outcome, error) { return Outcome{Verdict: Allow}, nil }

func TestRegistryValidation(t *testing.T) {
	r := NewRegistry()
	if err := r.Register(reg("Bad ID", ToolBefore, Closed, Minimal, allowH)); err == nil {
		t.Fatal("bad id accepted")
	}
	if err := r.Register(reg("a", "nope", Closed, Minimal, allowH)); err == nil {
		t.Fatal("unknown event accepted")
	}
	if err := r.Register(reg("a", ToolBefore, Closed, Minimal, allowH)); err != nil {
		t.Fatal(err)
	}
	if err := r.Register(reg("a", ToolBefore, Closed, Minimal, allowH)); err == nil {
		t.Fatal("duplicate accepted")
	}
	_, d1 := r.Manifest()
	x := reg("a", ToolBefore, Closed, Minimal, allowH)
	x.Version = "2"
	_ = r.Upsert(x)
	_, d2 := r.Manifest()
	if d1 == d2 {
		t.Fatal("manifest digest must change with metadata")
	}
}

func TestFailClosedAndOpenSemantics(t *testing.T) {
	r := NewRegistry()
	boom := func(context.Context, Context) (Outcome, error) { return Outcome{}, errors.New("boom") }
	slow := func(ctx context.Context, _ Context) (Outcome, error) {
		<-ctx.Done()
		time.Sleep(10 * time.Millisecond)
		return Outcome{Verdict: Allow}, nil
	}
	r.MustRegister(reg("err-open", ToolAfter, Open, Minimal, boom))
	r.MustRegister(reg("slow-closed", ToolBefore, Open, Minimal, slow)) // declared open but tool.before is closed
	r.MustRegister(reg("invalid", CompletionClaim, Closed, Minimal, func(context.Context, Context) (Outcome, error) { return Outcome{Verdict: "maybe"}, nil }))
	e := NewEngine(r, Standard)
	ctx := context.Background()
	if res := e.Dispatch(ctx, Context{Event: ToolAfter}); res.Blocked || res.Runs[0].Status != StatusError {
		t.Fatalf("open event error must allow: %+v", res)
	}
	if res := e.Dispatch(ctx, Context{Event: ToolBefore}); !res.Blocked || res.Runs[0].Status != StatusTimeout || res.Runs[0].FailMode != Closed {
		t.Fatalf("closed event timeout must deny: %+v", res)
	}
	if res := e.Dispatch(ctx, Context{Event: CompletionClaim}); !res.Blocked || res.Runs[0].Status != StatusInvalid {
		t.Fatalf("invalid verdict must deny: %+v", res)
	}
	r2 := NewRegistry()
	r2.MustRegister(reg("ok", ToolBefore, Closed, Minimal, allowH))
	if res := NewEngine(r2, Standard).Dispatch(ctx, Context{Event: ToolBefore, Truncated: true}); !res.Blocked || res.Runs[0].Status != StatusTruncated {
		t.Fatal("truncated input must deny on closed events")
	}
	r3 := NewRegistry()
	r3.MustRegister(reg("panic", ToolBefore, Closed, Minimal, func(context.Context, Context) (Outcome, error) { panic("x") }))
	if res := NewEngine(r3, Standard).Dispatch(ctx, Context{Event: ToolBefore}); !res.Blocked {
		t.Fatal("panicking closed hook must deny")
	}
}

func TestAggregationOrderingTransformAndKillSwitch(t *testing.T) {
	r := NewRegistry()
	var order []string
	mk := func(id string, prio int, v Verdict, prof Profile, protected bool) Registration {
		x := reg(id, ToolBefore, Closed, prof, func(_ context.Context, hc Context) (Outcome, error) {
			order = append(order, id)
			if v == Transform {
				return Outcome{Verdict: Transform, Transformed: "redacted"}, nil
			}
			if id == "z-check" && hc.Payload != "redacted" {
				return Outcome{Verdict: Deny, Reason: "transform not chained"}, nil
			}
			return Outcome{Verdict: v, Reason: id}, nil
		})
		x.Priority, x.Protected = prio, protected
		return x
	}
	r.MustRegister(mk("a-transform", 1, Transform, Minimal, false))
	r.MustRegister(mk("z-check", 2, Ask, Minimal, false))
	r.MustRegister(mk("strict-only", 3, Deny, Strict, false))
	e := NewEngine(r, Standard)
	res := e.Dispatch(context.Background(), Context{Event: ToolBefore, Payload: "raw"})
	if res.Verdict != Ask || res.Blocked || strings.Join(order, ",") != "a-transform,z-check" {
		t.Fatalf("res %+v order %v", res, order)
	}
	// strict profile runs the strict hook and deny wins
	order = nil
	if res := NewEngine(r, Strict).Dispatch(context.Background(), Context{Event: ToolBefore, Payload: "raw"}); !res.Blocked || res.BlockedBy != "strict-only" {
		t.Fatalf("strict: %+v", res)
	}
	// kill switch skips non-protected hooks only
	r.MustRegister(mk("protected-deny", 0, Deny, Minimal, true))
	e2 := NewEngine(r, Standard)
	e2.Disabled = map[string]bool{"protected-deny": true, "a-transform": true}
	if res := e2.Dispatch(context.Background(), Context{Event: ToolBefore}); !res.Blocked {
		t.Fatal("protected hook must ignore the kill switch")
	}
}

func TestClaudeMappingMatrix(t *testing.T) {
	cases := []struct {
		ev   ClaudeEvent
		v    Verdict
		code int
		out  string
	}{
		{"PreToolUse", Deny, 2, ""},
		{"PreToolUse", Allow, 0, `"permissionDecision":"allow"`},
		{"PreToolUse", Ask, 0, `"permissionDecision":"ask"`},
		{"UserPromptSubmit", Ask, 2, ""},
		{"Stop", Deny, 0, `"decision":"block"`},
		{"Stop", Allow, 0, ""},
		{"PostToolUse", Ask, 0, ""},
		{"PostToolUse", Deny, 0, `"decision":"block"`},
		{"SessionStart", Deny, 0, `"continue":false`},
		{"Notification", Deny, 0, ""},
	}
	for _, c := range cases {
		o := MapDecisionToClaudeCode(c.ev, c.v, "why", nil)
		if o.ExitCode != c.code || (c.out != "" && !strings.Contains(o.Stdout, c.out)) || (c.out == "" && c.code == 0 && o.Stdout != "") {
			t.Fatalf("%s/%s: %+v", c.ev, c.v, o)
		}
	}
	o := MapDecisionToClaudeCode("PreToolUse", Transform, "", map[string]any{"command": "ls"})
	if !strings.Contains(o.Stdout, `"updatedInput":{"command":"ls"}`) {
		t.Fatal(o.Stdout)
	}
	if f := FailClosedOutput("PreToolUse", "down"); f.ExitCode != 2 {
		t.Fatal("PreToolUse must fail closed")
	}
	if f := FailClosedOutput("Stop", "down"); !strings.Contains(f.Stdout, "block") {
		t.Fatal("Stop must fail closed")
	}
	if f := FailClosedOutput("PostToolUse", "down"); f.ExitCode != 0 || f.Stdout != "" {
		t.Fatal("PostToolUse fails open")
	}
	if ev := NeutralEventsFor("PreToolUse", "Edit"); len(ev) != 2 || ev[1] != FileBeforeWrite {
		t.Fatal(ev)
	}
	s, err := GenerateClaudeSettings(SettingsOptions{ShimCommand: "/opt/msn/bin/hook-shim", Events: ClaudeEventsForProfile(Minimal)})
	if err != nil || len(s) != 4 || s["PreToolUse"] == nil {
		t.Fatalf("%v %v", s, err)
	}
	if _, err := GenerateClaudeSettings(SettingsOptions{ShimCommand: "rm -rf /; x"}); err == nil {
		t.Fatal("unsafe shim command accepted")
	}
	big := bytes.Repeat([]byte("a"), 100)
	if req := BuildWireRequest("PreToolUse", "s", big, 10); !req.Truncated {
		t.Fatal("oversize must be truncated")
	}
	req := BuildWireRequest("PreToolUse", "s", []byte(`{"tool_name":"Write","tool_input":{"file_path":"a"}}`), 1000)
	if req.ToolName != "Write" || len(req.Events) != 2 || req.Truncated {
		t.Fatalf("%+v", req)
	}
}

type fakeNative struct{ last WireRequest }

func (f *fakeNative) HandleNativeHook(_ context.Context, sid, tok string, req WireRequest) (WireResponse, error) {
	if tok != "good" {
		return WireResponse{}, ErrUnauthorized
	}
	f.last = req
	if req.ToolName == "Bash" {
		return WireResponse{Verdict: Deny, Reason: "no"}, nil
	}
	if req.ToolName == "Boom" {
		return WireResponse{}, errors.New("db down")
	}
	return WireResponse{Verdict: Allow}, nil
}

func TestHTTPEndpoint(t *testing.T) {
	f := &fakeNative{}
	srv := httptest.NewServer(HTTPHandler(f))
	defer srv.Close()
	post := func(tok string, req WireRequest) (*http.Response, WireResponse) {
		b, _ := json.Marshal(req)
		r, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/hooks/claude-code", bytes.NewReader(b))
		r.Header.Set("Authorization", "Bearer "+tok)
		r.Header.Set("X-MSN-Session", "hs_1")
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var wr WireResponse
		_ = json.NewDecoder(resp.Body).Decode(&wr)
		return resp, wr
	}
	if resp, _ := post("bad", WireRequest{Protocol: WireProtocol}); resp.StatusCode != 401 {
		t.Fatal("bad token accepted")
	}
	if _, wr := post("good", WireRequest{Protocol: WireProtocol, VendorEvent: "PreToolUse", ToolName: "Bash"}); wr.Verdict != Deny {
		t.Fatal(wr)
	}
	if _, wr := post("good", WireRequest{Protocol: WireProtocol, VendorEvent: "PreToolUse", ToolName: "Boom"}); wr.Verdict != Deny {
		t.Fatal("harness errors must fail closed")
	}
	if resp, _ := post("good", WireRequest{Protocol: "other"}); resp.StatusCode != 400 {
		t.Fatal("protocol check")
	}
	if resp, _ := post("good", WireRequest{Protocol: WireProtocol, SessionID: "hs_other"}); resp.StatusCode != 401 {
		t.Fatal("session mismatch accepted")
	}
}

type slowNative struct{ wait time.Duration }

func (s slowNative) HandleNativeHook(ctx context.Context, _, _ string, _ WireRequest) (WireResponse, error) {
	select {
	case <-ctx.Done():
		return WireResponse{Verdict: Deny, Reason: "cancelled"}, nil
	case <-time.After(s.wait):
		return WireResponse{Verdict: Allow}, nil
	}
}

// A pre-tool hook may wait (inline approval) longer than the server's ReadTimeout: the request context must not be
// cancelled by the read deadline once the body was read.
func TestHTTPEndpointOutlivesReadTimeout(t *testing.T) {
	srv := httptest.NewUnstartedServer(HTTPHandler(slowNative{wait: 600 * time.Millisecond}))
	srv.Config.ReadTimeout = 150 * time.Millisecond
	srv.Start()
	defer srv.Close()
	b, _ := json.Marshal(WireRequest{Protocol: WireProtocol, VendorEvent: "PreToolUse", ToolName: "Bash"})
	r, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/hooks/claude-code", bytes.NewReader(b))
	r.Header.Set("Authorization", "Bearer x")
	r.Header.Set("X-MSN-Session", "hs_1")
	resp, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var wr WireResponse
	_ = json.NewDecoder(resp.Body).Decode(&wr)
	if wr.Verdict != Allow {
		t.Fatalf("request context cancelled by ReadTimeout: %+v", wr)
	}
}
