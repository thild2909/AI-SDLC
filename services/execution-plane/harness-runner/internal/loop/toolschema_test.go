package loop

import (
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

func TestLocalToolsCarryInputSchemas(t *testing.T) {
	for capability, d := range LocalTools {
		if d.Input == nil {
			t.Fatalf("%s has no input schema", capability)
		}
	}
	ct := &CompositeTools{}
	if d, _ := ct.Describe("fs.write", map[string]any{}); d.Input == nil || !d.Input.Fields["content"].Required {
		t.Fatalf("Describe must expose the schema: %+v", d)
	}
}

func TestValidateArgs(t *testing.T) {
	fields := func(vs []Violation) string {
		var out []string
		for _, v := range vs {
			out = append(out, v.Field)
		}
		return strings.Join(out, ",")
	}
	for i, tc := range []struct {
		capability string
		args       map[string]any
		want       string // comma-separated violating fields, "" = valid
	}{
		{"fs.read", map[string]any{"path": "src/a.ts"}, ""},
		{"fs.read", map[string]any{}, "path"},
		{"fs.read", map[string]any{"path": 7.0}, "path"},
		{"fs.read", map[string]any{"path": ""}, "path"},
		{"fs.read", map[string]any{"path": strings.Repeat("a", maxPathLen+1)}, "path"},
		{"fs.read", map[string]any{"path": "a\x00b"}, "path"},
		{"fs.list", map[string]any{}, ""},
		{"fs.write", map[string]any{"path": "a.ts", "content": "x"}, ""},
		{"fs.write", map[string]any{"path": "a.json", "content": map[string]any{"k": 1.0}}, ""},
		{"fs.write", map[string]any{"path": "a.ts"}, "content"},
		{"fs.write", map[string]any{"path": "a.ts", "content": strings.Repeat("x", maxWriteBytes+1)}, "content"},
		{"fs.write", map[string]any{"path": "a.ts", "content": "x", "pad": strings.Repeat("y", maxWriteBytes+(64<<10))}, "*"},
		{"shell.exec", map[string]any{"command": "go test ./..."}, ""},
		{"shell.exec", map[string]any{"argv": []any{"go", "test"}}, ""},
		{"shell.exec", map[string]any{"argv": []string{"go", "test"}}, ""},
		{"shell.exec", map[string]any{}, "command|argv"},
		{"shell.exec", map[string]any{"command": 42.0}, "command"},
		{"shell.exec", map[string]any{"argv": []any{"go", 1.0}}, "argv"},
		{"shell.exec", map[string]any{"command": "ls", "timeout_ms": 0.0}, "timeout_ms"},
		{"shell.exec", map[string]any{"command": "ls", "timeout_ms": "10"}, "timeout_ms"},
		{"test.run", map[string]any{"command": "go test", "check_id": "unit"}, ""},
		{"check.run", map[string]any{"command": "lint", "check_id": 3.0}, "check_id"},
	} {
		got := fields(ValidateArgs(LocalToolSchemas[tc.capability], tc.args))
		if got != tc.want {
			t.Errorf("case %d %s: violations %q want %q", i, tc.capability, got, tc.want)
		}
	}
	strict := &InputSchema{Fields: map[string]FieldSpec{"n": {Type: TInteger, Required: true}}}
	if got := fields(ValidateArgs(strict, map[string]any{"n": 1.5, "x": true})); got != "n,x" {
		t.Fatalf("strict schema: %q", got)
	}
	if ValidateArgs(nil, map[string]any{"anything": 1}) != nil {
		t.Fatal("nil schema validates nothing")
	}
}

// An invalid tool call is answered with structured BAD_INPUT feedback, never reaches policy nor the tool, and the
// session continues normally (no failure attribution / repair attempt).
func TestInvalidToolArgsFedBackAsBadInput(t *testing.T) {
	ws := newWorkspace(map[string]string{"src/auth/login.ts": "export const x = 1;\n"})
	ft := newTools(ws)
	for _, c := range []string{"fs.write", "shell.exec"} {
		d := ft.catalog[c]
		d.Input = LocalToolSchemas[c]
		ft.catalog[c] = d
	}
	h := build(t, hopts{ws: ws, tools: ft, turns: []adapters.MockTurn{
		turn(tool("fs.write", map[string]any{"path": "src/auth/login.ts"}, "w1"), tool("shell.exec", map[string]any{"command": 42.0}, "s1")),
		turn(write("src/auth/login.ts", good, "w2")),
		turn(claim("done")),
	}})
	r := h.run(t, 1)
	if r.Outcome != ReadyForVerification {
		t.Fatalf("%s %s", r.Outcome, r.Reason)
	}
	if got := h.tools.caps(); len(got) != 1 || got[0] != "fs.write" || h.tools.invocations[0].Args["content"] != good {
		t.Fatalf("only the valid call may execute: %v", got)
	}
	for _, p := range h.policy.Requests {
		if p.Phase == "TOOL_CALL" && p.Action == "shell.exec" {
			t.Fatal("invalid call must be rejected before the permission pipeline")
		}
	}
	fed := h.exec.Inputs[1].Input.ToolResults
	if len(fed) != 2 {
		t.Fatalf("feedback %+v", fed)
	}
	w, s := fed[0], fed[1]
	if w.CallID != "w1" || w.Status != "denied" || w.ErrorCode != "BAD_INPUT" || !strings.Contains(w.Message, "content: required") || !strings.Contains(w.Message, "not executed") {
		t.Fatalf("fs.write feedback %+v", w)
	}
	if s.CallID != "s1" || s.ErrorCode != "BAD_INPUT" || !strings.Contains(s.Message, "command: must be a string") {
		t.Fatalf("shell.exec feedback %+v", s)
	}
	out, _ := w.Output.(map[string]any)
	if out["error_code"] != "BAD_INPUT" || out["input_schema"] == nil {
		t.Fatalf("structured output %+v", w.Output)
	}
	if vs, _ := out["violations"].([]Violation); len(vs) != 1 || vs[0].Field != "content" {
		t.Fatalf("violations %+v", out["violations"])
	}
	k := kinds(h.journal(t))
	if k[state.KToolDenied] != 2 || k[state.KFailureAttributed] != 0 {
		t.Fatalf("journal kinds %v", k)
	}
	if len(h.attr.Reqs) != 0 {
		t.Fatal("a schema rejection is model feedback, not a failure to attribute")
	}
}
