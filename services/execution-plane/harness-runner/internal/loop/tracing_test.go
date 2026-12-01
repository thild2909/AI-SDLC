package loop

import (
	"context"
	"strings"
	"testing"

	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/tracing"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace/noop"
)

func installMemTracer(t *testing.T) *tracetest.InMemoryExporter {
	t.Helper()
	exp := tracetest.NewInMemoryExporter()
	tp := tracing.Install("harness-runner", exp)
	t.Cleanup(func() {
		_ = tp.Shutdown(context.Background())
		otel.SetTracerProvider(noop.NewTracerProvider())
		otel.SetTextMapPropagator(propagation.TraceContext{})
	})
	return exp
}

func spanAttrs(s tracetest.SpanStub) map[string]string {
	m := map[string]string{}
	for _, kv := range s.Attributes {
		m[string(kv.Key)] = kv.Value.Emit()
	}
	return m
}

// TestLoopSpans: a run produces one task span, one span per turn and one per tool call (with tenant / task / role /
// capability / verdict / tokens), all in one trace — and no prompt, argument, file or claim content in attributes.
func TestLoopSpans(t *testing.T) {
	exp := installMemTracer(t)
	const secret = "SECRET-PROMPT-CONTENT-7f3a"
	p := &clients.FakePolicy{Rule: func(r *platformv1.PolicyRequest) (string, string, error) {
		if r.Action == "scm.push" {
			return "deny", "push denied " + secret, nil
		}
		return "allow", "", nil
	}}
	h := build(t, hopts{policy: p, turns: []adapters.MockTurn{
		turn(text("thinking about "+secret), tool("fs.read", map[string]any{"path": "src/" + secret + ".ts"}, "c1"), write("src/auth/login.ts", good, "c2"), usage(1000, 200, 0.01)),
		turn(tool("scm.push", map[string]any{"branch": secret}, "p1"), tool("test.run", map[string]any{"command": "npm test " + secret}, "c3"), usage(500, 100, 0.005)),
		turn(claim("implemented "+secret, "ev_1")),
	}})
	r := h.run(t, 1)
	if r.Outcome != ReadyForVerification {
		t.Fatalf("outcome %s: %s", r.Outcome, r.Reason)
	}

	spans := exp.GetSpans()
	byName := map[string][]tracetest.SpanStub{}
	for _, s := range spans {
		byName[s.Name] = append(byName[s.Name], s)
		for _, kv := range s.Attributes {
			if strings.Contains(kv.Value.Emit(), secret) || strings.Contains(kv.Value.Emit(), "checkPassword") {
				t.Fatalf("span %s attribute %s leaks content: %q", s.Name, kv.Key, kv.Value.Emit())
			}
		}
		if strings.Contains(s.Status.Description, secret) {
			t.Fatalf("span %s status leaks content", s.Name)
		}
		for _, ev := range s.Events {
			for _, kv := range ev.Attributes {
				if strings.Contains(kv.Value.Emit(), secret) {
					t.Fatalf("span %s event leaks content", s.Name)
				}
			}
		}
	}
	if len(byName["harness.task.run"]) != 1 {
		t.Fatalf("task spans: %v", byName)
	}
	task := byName["harness.task.run"][0]
	ta := spanAttrs(task)
	if ta["msn.outcome"] != string(ReadyForVerification) || ta["msn.tenant_id"] != tenant || ta["msn.task_id"] == "" || ta["msn.role"] == "" ||
		ta["msn.tokens_in"] != "1500" || ta["msn.tokens_out"] != "300" || ta["msn.turns"] != "3" {
		t.Fatalf("task attrs %v", ta)
	}
	if n := len(byName["harness.turn"]); n != 3 {
		t.Fatalf("turn spans %d", n)
	}
	if a := spanAttrs(byName["harness.turn"][0]); a["msn.turn"] != "0" || a["msn.tokens_in"] != "1000" || a["msn.tool_call_requests"] != "2" {
		t.Fatalf("turn attrs %v", a)
	}
	verdicts := map[string]string{}
	for _, s := range byName["harness.tool_call"] {
		a := spanAttrs(s)
		verdicts[a["msn.capability"]] = a["msn.verdict"]
		if a["msn.tenant_id"] != tenant || a["msn.tool_call_id"] == "" {
			t.Fatalf("tool attrs %v", a)
		}
	}
	if verdicts["fs.read"] != "allow" || verdicts["scm.push"] != "deny" || verdicts["test.run"] != "allow" {
		t.Fatalf("verdicts %v", verdicts)
	}
	for _, s := range spans {
		if s.SpanContext.TraceID() != task.SpanContext.TraceID() {
			t.Fatalf("span %s is in another trace", s.Name)
		}
	}
}

// TestLoopNoSpansWithoutProvider: with the default (no-op) provider the loop records nothing.
func TestLoopNoSpansWithoutProvider(t *testing.T) {
	otel.SetTracerProvider(noop.NewTracerProvider())
	ctx, span := startTaskSpan(context.Background(), "harness.task.run", nil, 1)
	if span.IsRecording() || span.SpanContext().IsValid() {
		t.Fatal("span must be a no-op without a provider")
	}
	h := build(t, hopts{turns: []adapters.MockTurn{turn(claim("done"))}})
	_ = h.run(t, 1)
	endTaskSpan(span, Result{}, nil)
	_ = ctx
}
