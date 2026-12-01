"""OpenTelemetry tracing of the gateway: off without OTEL_EXPORTER_OTLP_ENDPOINT; when on, one `mgw.<endpoint>` span
per request (route, tokens, cost, outcome) continuing the caller's W3C trace — and never message content."""
from __future__ import annotations

from collections.abc import Iterator

import pytest
from mgw_fakes import chat
from msn_model_gateway import tracing
from opentelemetry import trace
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

SECRET = "SECRET-PROMPT-4c2d"
TRACE_ID = "0af7651916cd43dd8448eb211c80319c"


@pytest.fixture
def no_otel_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", raising=False)


@pytest.fixture
def spans(no_otel_env: None) -> Iterator[InMemorySpanExporter]:
    exp = InMemorySpanExporter()
    assert tracing.init_tracing("model-gateway-test", exporter=exp, instrument_libraries=False)
    try:
        yield exp
    finally:
        tracing.shutdown_tracing()


def _no_content(exp: InMemorySpanExporter) -> None:
    for s in exp.get_finished_spans():
        for k, v in (s.attributes or {}).items():
            assert SECRET not in str(v), f"span {s.name} attribute {k} leaks content"
        assert SECRET not in (s.status.description or "")
        for ev in s.events:
            assert SECRET not in str(dict(ev.attributes or {}))


async def test_tracing_off_without_endpoint(no_otel_env: None) -> None:
    assert tracing.init_tracing() is False and not tracing.tracing_enabled()
    async with tracing.request_span("chat", "t1", "msn-fast") as span:
        assert span is None
    tracing.annotate({"x": 1})  # no-op
    tracing.instrument_fastapi(object())  # no-op
    tracing.flush_tracing()
    tracing.shutdown_tracing()


def test_endpoint_env_enables(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
    try:
        assert tracing.init_tracing(instrument_libraries=False) is True
    finally:
        tracing.shutdown_tracing()
    assert not tracing.tracing_enabled()


@pytest.mark.asyncio
async def test_request_span_continues_caller_trace_without_content(spans: InMemorySpanExporter, make_gw) -> None:  # type: ignore[no-untyped-def]
    gw = make_gw()
    headers = {**gw.svc(), "traceparent": f"00-{TRACE_ID}-b7ad6b7169203331-01"}
    r = await gw.post("/v1/chat/completions", chat(f"hi {SECRET}", "msn-fast"), headers)
    assert r.status_code == 200, r.text
    [s] = [s for s in spans.get_finished_spans() if s.name == "mgw.chat"]
    assert format(s.context.trace_id, "032x") == TRACE_ID, "the caller's trace continues in the gateway"
    a = dict(s.attributes or {})
    assert a["msn.tenant_id"] == "t_acme" and a["msn.task_id"] == "task_1" and a["msn.outcome"] == "ok"
    assert a["msn.deployment"] == "local/llama3.1" and a["msn.attempts"] >= 0 and a["msn.failover"] is False
    assert a["gen_ai.request.model"] == "msn-fast" and "gen_ai.usage.output_tokens" in a and "msn.cost_usd" in a
    assert a["msn.latency_ms"] >= 0
    assert any(x.kind is trace.SpanKind.SERVER for x in spans.get_finished_spans()), "FastAPI server span"
    _no_content(spans)


@pytest.mark.asyncio
async def test_failed_request_span_records_status_not_message(spans: InMemorySpanExporter, make_gw) -> None:  # type: ignore[no-untyped-def]
    gw = make_gw()
    r = await gw.post("/v1/chat/completions", chat(SECRET, f"no-such-model-{SECRET}"), gw.svc())
    assert r.status_code >= 400
    [s] = [s for s in spans.get_finished_spans() if s.name == "mgw.chat"]
    a = dict(s.attributes or {})
    assert s.status.status_code is trace.StatusCode.ERROR and a["msn.outcome"] == "error"
    assert a["http.response.status_code"] == r.status_code
    # the requested model name is client input: kept only as the (truncated) model id, never the message
    for k, v in a.items():
        if k != "gen_ai.request.model":
            assert SECRET not in str(v), k
