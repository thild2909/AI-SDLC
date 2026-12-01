package loop

import (
	"context"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
)

// OpenTelemetry spans of the harness loop: one per task run / resume, one per vendor turn, one per tool call.
// Without a configured tracer provider (internal/tracing.Init) every call below is a no-op on the global no-op
// provider. Privacy rule: attributes are identifiers, counts and verdicts only — never prompt, args, tool output,
// file content or free-text reasons.

const tracerName = "msn.harness.loop"

func tracer() trace.Tracer { return otel.Tracer(tracerName) }

func contractAttrs(ct *commonv1.TaskContract) []attribute.KeyValue {
	if ct == nil {
		return nil
	}
	return []attribute.KeyValue{
		attribute.String("msn.tenant_id", ct.GetScope().GetTenantId()),
		attribute.String("msn.project_id", ct.GetScope().GetProjectId()),
		attribute.String("msn.task_id", ct.GetTaskId()),
		attribute.String("msn.role", contract.RoleName(ct.GetRole())),
		attribute.String("msn.risk_tier", ct.GetRiskTier().String()),
	}
}

func startTaskSpan(ctx context.Context, name string, ct *commonv1.TaskContract, fencing int64) (context.Context, trace.Span) {
	return tracer().Start(ctx, name, trace.WithSpanKind(trace.SpanKindInternal),
		trace.WithAttributes(append(contractAttrs(ct), attribute.Int64("msn.fencing_token", fencing))...))
}

// endTaskSpan records the run's outcome and usage. Errors are recorded by herr code only (messages may echo content).
func endTaskSpan(span trace.Span, r Result, err error) {
	if span.IsRecording() {
		span.SetAttributes(
			attribute.String("msn.outcome", string(r.Outcome)),
			attribute.String("msn.error_code", string(r.ErrorCode)),
			attribute.String("msn.session_id", r.SessionID),
			attribute.String("msn.agent_run_id", r.AgentRunID),
			attribute.String("msn.model", r.Model),
			attribute.Int("msn.turns", r.Turns),
			attribute.Int("msn.attempts", r.Attempts),
			attribute.Int64("msn.tokens_in", r.Usage.TokensIn),
			attribute.Int64("msn.tokens_out", r.Usage.TokensOut),
			attribute.Float64("msn.cost_usd", r.Usage.USD),
			attribute.Int64("msn.tool_calls", r.Usage.ToolCalls),
			attribute.Int("msn.evidence_count", len(r.EvidenceIDs)),
		)
		switch {
		case err != nil:
			span.SetStatus(codes.Error, string(herr.CodeOf(err)))
		case r.Outcome == Failed:
			span.SetStatus(codes.Error, string(Failed))
		}
	}
	span.End()
}

func startTurnSpan(ctx context.Context, s *Session, turnIndex int) (context.Context, trace.Span) {
	attrs := append(contractAttrs(s.Contract), attribute.Int("msn.turn", turnIndex))
	if s.St != nil {
		attrs = append(attrs, attribute.String("msn.model", s.St.Routing.Model), attribute.String("msn.model_tier", string(s.St.Routing.Tier)))
	}
	return tracer().Start(ctx, "harness.turn", trace.WithAttributes(attrs...))
}

// endTurnSpan summarizes the turn's events: counts by kind and the tokens reported in usage events.
func endTurnSpan(span trace.Span, events []adapters.Event, err error) {
	if span.IsRecording() {
		var in, out int64
		var usd float64
		calls, claims := 0, 0
		errCode := ""
		for _, e := range events {
			switch e.Type {
			case adapters.EvUsage:
				in, out, usd = in+e.TokensIn, out+e.TokensOut, usd+e.USD
			case adapters.EvToolCallRequest:
				calls++
			case adapters.EvCompletionClaim:
				claims++
			case adapters.EvError:
				if errCode == "" {
					errCode = e.Code
				}
			}
		}
		span.SetAttributes(attribute.Int("msn.events", len(events)), attribute.Int("msn.tool_call_requests", calls),
			attribute.Int("msn.completion_claims", claims), attribute.Int64("msn.tokens_in", in), attribute.Int64("msn.tokens_out", out),
			attribute.Float64("msn.cost_usd", usd))
		if errCode != "" {
			span.SetAttributes(attribute.String("msn.error_code", errCode))
			span.SetStatus(codes.Error, errCode)
		}
		if err != nil {
			span.SetStatus(codes.Error, string(herr.CodeOf(err)))
		}
	}
	span.End()
}

func startToolSpan(ctx context.Context, s *Session, e adapters.Event) (context.Context, trace.Span) {
	attrs := append(contractAttrs(s.Contract), attribute.String("msn.tool_call_id", e.CallID), attribute.String("msn.capability", e.Capability))
	return tracer().Start(ctx, "harness.tool_call", trace.WithAttributes(attrs...))
}

// recordDecision tags the current tool-call span with the permission verdict (allow | ask | deny).
func recordDecision(ctx context.Context, dd decision) {
	if span := trace.SpanFromContext(ctx); span.IsRecording() {
		span.SetAttributes(attribute.String("msn.verdict", dd.Verdict), attribute.String("msn.side_effect_class", dd.SE),
			attribute.String("msn.policy_decision_id", dd.DecisionID), attribute.String("msn.deny_code", string(dd.Code)))
	}
}

func endToolSpan(span trace.Span, res adapters.ToolResult, pause string, err error) {
	if span.IsRecording() {
		span.SetAttributes(attribute.String("msn.tool_status", res.Status), attribute.String("msn.error_code", res.ErrorCode),
			attribute.Bool("msn.awaiting_approval", pause != ""))
		if err != nil {
			span.SetStatus(codes.Error, string(herr.CodeOf(err)))
		} else if res.Status == "error" {
			span.SetStatus(codes.Error, res.ErrorCode)
		}
	}
	span.End()
}
