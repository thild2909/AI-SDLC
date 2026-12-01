package hooks

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestShimForwardsAndMaps(t *testing.T) {
	var got WireRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok" || r.Header.Get("X-MSN-Session") != "hs_1" {
			w.WriteHeader(401)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&got)
		if got.ToolName == "Bash" {
			_ = json.NewEncoder(w).Encode(WireResponse{Verdict: Deny, Reason: "git push blocked"})
			return
		}
		_ = json.NewEncoder(w).Encode(WireResponse{Verdict: Allow})
	}))
	defer srv.Close()
	env := ShimEnv{Endpoint: srv.URL, Token: "tok", SessionID: "hs_1"}
	o := RunShim(context.Background(), "PreToolUse", strings.NewReader(`{"tool_name":"Bash","tool_input":{"command":"git push"}}`), env, nil)
	if o.ExitCode != 2 || !strings.Contains(o.Stderr, "git push blocked") || got.ToolInput["command"] != "git push" {
		t.Fatalf("%+v %+v", o, got)
	}
	o = RunShim(context.Background(), "", strings.NewReader(`{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{}}`), env, nil)
	if o.ExitCode != 0 || !strings.Contains(o.Stdout, `"permissionDecision":"allow"`) {
		t.Fatalf("%+v", o)
	}
	// wrong token ⇒ 401 ⇒ fail closed
	bad := env
	bad.Token = "x"
	if o := RunShim(context.Background(), "Stop", strings.NewReader(`{}`), bad, nil); !strings.Contains(o.Stdout, `"decision":"block"`) {
		t.Fatalf("%+v", o)
	}
}

func TestShimFailsClosed(t *testing.T) {
	down := ShimEnv{Endpoint: "http://127.0.0.1:1/v1/hooks/claude-code", Token: "t", SessionID: "s"}
	if o := RunShim(context.Background(), "PreToolUse", strings.NewReader(`{}`), down, nil); o.ExitCode != 2 {
		t.Fatalf("PreToolUse must fail closed: %+v", o)
	}
	if o := RunShim(context.Background(), "Stop", strings.NewReader(`{}`), down, nil); !strings.Contains(o.Stdout, "block") {
		t.Fatalf("Stop must fail closed: %+v", o)
	}
	if o := RunShim(context.Background(), "PostToolUse", strings.NewReader(`{}`), down, nil); o.ExitCode != 0 || o.Stdout != "" {
		t.Fatalf("PostToolUse fails open: %+v", o)
	}
	if o := RunShim(context.Background(), "PreToolUse", strings.NewReader(`{}`), ShimEnv{}, nil); o.ExitCode != 2 {
		t.Fatal("missing env must fail closed")
	}
	if o := RunShim(context.Background(), "Bogus", strings.NewReader(`{}`), down, nil); o.ExitCode != 2 {
		t.Fatal("unknown events fail closed")
	}
	// invalid verdict from the harness
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"verdict":"maybe"}`)) }))
	defer srv.Close()
	if o := RunShim(context.Background(), "PreToolUse", strings.NewReader(`{}`), ShimEnv{Endpoint: srv.URL, Token: "t", SessionID: "s"}, nil); o.ExitCode != 2 {
		t.Fatal("invalid verdict must fail closed")
	}
}
