"""OpenTelemetry tracing (opt-in via OTEL_EXPORTER_OTLP_ENDPOINT, zero-cost when off) and the Prometheus /metrics of
the AI service. Privacy rule: no prompt / query / memory / evidence / claim text in span attributes."""
from __future__ import annotations

from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from msn_ai.core import telemetry
from msn_ai.core.llm import GatewayLLM, LLMRequest, Message
from msn_ai.core.settings import Settings
from msn_ai.core.telemetry import METRICS, init_tracing, shutdown_tracing, traced, tracing_enabled

SECRET = "SECRET-CONTENT-9b1e"


@pytest.fixture
def no_otel_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", raising=False)


@pytest.fixture
def spans(no_otel_env: None) -> Iterator[InMemorySpanExporter]:
    exp = InMemorySpanExporter()
    assert init_tracing("msn-ai-test", exporter=exp, instrument_libraries=False)
    try:
        yield exp
    finally:
        shutdown_tracing()


def _no_content(exp: InMemorySpanExporter) -> None:
    for s in exp.get_finished_spans():
        for k, v in (s.attributes or {}).items():
            assert SECRET not in str(v), f"span {s.name} attribute {k} leaks content"
        assert SECRET not in (s.status.description or "")
        for ev in s.events:
            assert SECRET not in str(dict(ev.attributes or {}))


def _counter(name: str, **labels: str) -> float:
    return METRICS.registry.get_sample_value(name, labels) or 0.0


# ---------------------------------------------------------------- off by default
def test_tracing_is_a_noop_without_endpoint(no_otel_env: None) -> None:
    assert init_tracing("msn-ai") is False
    assert not tracing_enabled()
    calls: list[int] = []

    @traced("x", attrs=lambda: (_ for _ in ()).throw(AssertionError("attrs must not run when off")))
    def f() -> int:
        calls.append(1)
        return 7

    assert f() == 7 and calls == [1]
    assert not trace.get_current_span().is_recording()
    telemetry.instrument_fastapi(object())  # no-op, must not touch the app
    shutdown_tracing()  # safe when off


def test_endpoint_env_enables_tracing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
    try:
        assert init_tracing("msn-ai", instrument_libraries=False) is True
        assert tracing_enabled()
    finally:
        shutdown_tracing()
    assert not tracing_enabled()


def test_unsupported_protocol_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_PROTOCOL", "carrier-pigeon")
    with pytest.raises(ValueError):
        init_tracing("msn-ai", instrument_libraries=False)
    assert not tracing_enabled()


# ---------------------------------------------------------------- LLM calls
class _Resp:
    def __init__(self) -> None:
        self.choices = [SimpleNamespace(message=SimpleNamespace(content=f"answer {SECRET}"))]
        self.model = "claude-test"
        self.usage = SimpleNamespace(prompt_tokens=120, completion_tokens=30)
        self._hidden_params = {"response_cost": 0.0021}


def test_llm_call_span_and_metrics_without_prompt_text(spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch) -> None:
    import litellm

    seen: dict[str, Any] = {}

    def fake_completion(**kw: Any) -> _Resp:
        seen.update(kw)
        return _Resp()

    monkeypatch.setattr(litellm, "completion", fake_completion)
    before = _counter("msn_ai_llm_calls_total", tier="fast", model="claude-test", outcome="ok")
    tok_before = _counter("msn_ai_llm_tokens_total", tier="fast", type="input")
    llm = GatewayLLM(Settings(model_gateway_url="http://gw", llm_mode="gateway"))
    out = llm.complete(LLMRequest(messages=[Message("user", f"please {SECRET}")], model_tier="fast", tenant_id="t1",
                                  task_id="T-1", agent_role="developer"))
    assert out.tokens_in == 120 and out.usd == pytest.approx(0.0021)
    [s] = [s for s in spans.get_finished_spans() if s.name == "llm.complete"]
    a = dict(s.attributes or {})
    assert a["msn.model_tier"] == "fast" and a["gen_ai.response.model"] == "claude-test"
    assert a["gen_ai.usage.input_tokens"] == 120 and a["gen_ai.usage.output_tokens"] == 30
    assert a["msn.cost_usd"] == pytest.approx(0.0021) and a["msn.outcome"] == "ok" and a["msn.tenant_id"] == "t1"
    assert a["msn.latency_ms"] >= 0
    _no_content(spans)
    assert _counter("msn_ai_llm_calls_total", tier="fast", model="claude-test", outcome="ok") == before + 1
    assert _counter("msn_ai_llm_tokens_total", tier="fast", type="input") == tok_before + 120


def test_llm_error_is_recorded_by_type_only(spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch) -> None:
    import litellm

    def boom(**_: Any) -> Any:
        raise RuntimeError(f"upstream echoed {SECRET}")

    monkeypatch.setattr(litellm, "completion", boom)
    before = _counter("msn_ai_llm_calls_total", tier="balanced", model="", outcome="error")
    with pytest.raises(RuntimeError):
        GatewayLLM(Settings()).complete(LLMRequest(messages=[Message("user", SECRET)]))
    [s] = [s for s in spans.get_finished_spans() if s.name == "llm.complete"]
    assert s.status.status_code is trace.StatusCode.ERROR and dict(s.attributes or {})["error.type"] == "RuntimeError"
    _no_content(spans)
    assert _counter("msn_ai_llm_calls_total", tier="balanced", model="", outcome="error") == before + 1


# ---------------------------------------------------------------- judgments, groundedness, RAG, memory
def test_judgment_span_and_metrics(spans: InMemorySpanExporter) -> None:
    from msn_ai.decision import DecisionPlane, RiskSignals, default_plane

    class Model:
        model_id = "judge"

        def answer(self, point_id: str, questions: Any, context: str) -> dict[str, object]:
            # the judge runs in the plane's thread pool: its context must still be the judgment span
            assert trace.get_current_span().is_recording()
            return {"touches_auth": False, "touches_payment": False, "touches_secrets": False, "touches_pii": False,
                    "data_migration": False, "production_data_impact": False, "compliance_scope": False,
                    "cross_module": True, "docs_only": False, "blast_radius": 1}

    before = _counter("msn_ai_judgments_total", point="risk_tier", mode="shadow", decided_by="rule", agreement="disagree")
    plane = default_plane(DecisionPlane(model=Model(), modes={"risk_tier": "shadow"}))
    plane.decide("risk_tier", RiskSignals(f"Add button {SECRET}"), "t1")
    [s] = [s for s in spans.get_finished_spans() if s.name == "judgment.decide"]
    a = dict(s.attributes or {})
    assert a["msn.judgment.point"] == "risk_tier" and a["msn.judgment.mode"] == "shadow"
    assert a["msn.judgment.agreement"] == "disagree" and a["msn.judgment.decided_by"] == "rule"
    _no_content(spans)
    assert _counter("msn_ai_judgments_total", point="risk_tier", mode="shadow", decided_by="rule",
                    agreement="disagree") == before + 1


def test_groundedness_span_and_metrics(spans: InMemorySpanExporter) -> None:
    from msn_ai.verification.groundedness import Evidence, GroundednessVerifier

    before = _counter("msn_ai_groundedness_verdicts_total", mode="rule", verdict="ungrounded")
    rep = GroundednessVerifier().verify([Evidence("E1", f"TokenService.verify checks the JWT signature {SECRET}")],
                                        f"The service {SECRET} rotates signing keys every hour [E9].", tenant_id="t1")
    assert not rep.grounded
    [s] = [s for s in spans.get_finished_spans() if s.name == "groundedness.verify"]
    a = dict(s.attributes or {})
    assert a["msn.groundedness.grounded"] is False and a["msn.groundedness.claims"] >= 1 and a["msn.tenant_id"] == "t1"
    _no_content(spans)
    assert _counter("msn_ai_groundedness_verdicts_total", mode="rule", verdict="ungrounded") == before + 1


def test_rag_search_and_rerank_spans(spans: InMemorySpanExporter) -> None:
    from msn_ai.knowledge import KnowledgeService
    from msn_ai.knowledge.graph import KnowledgeGraph
    from msn_ai.knowledge.memory_store import InMemoryKgStore
    from msn_ai.knowledge.rag import CodeSearchIndex, HashingEmbedder
    from msn_ai.knowledge.rag.rerank import LexicalReranker

    svc = KnowledgeService(KnowledgeGraph(InMemoryKgStore()), CodeSearchIndex(HashingEmbedder(64)),
                           reranker=LexicalReranker())
    res = svc.search_with_evidence("t1", f"verify jwt {SECRET}", k=3, task_id="T-1")
    names = [s.name for s in spans.get_finished_spans()]
    assert "rag.search" in names and "rag.rerank" in names
    search = next(s for s in spans.get_finished_spans() if s.name == "rag.search")
    rerank = next(s for s in spans.get_finished_spans() if s.name == "rag.rerank")
    assert rerank.parent is not None and rerank.parent.span_id == search.context.span_id
    a = dict(search.attributes or {})
    assert a["msn.tenant_id"] == "t1" and a["msn.rag.k"] == 3 and a["msn.rag.sufficient"] is res.evidence.sufficient
    _no_content(spans)
    assert (METRICS.registry.get_sample_value("msn_ai_retrieval_duration_seconds_count", {"kind": "rag", "outcome": "ok"})
            or 0) >= 1


def test_memory_retrieve_span(spans: InMemorySpanExporter) -> None:
    from msn_ai.core.vocabulary import AgentRole
    from msn_ai.memory import (
        InMemoryMemoryStore,
        ManualClock,
        MemoryActor,
        MemoryManager,
        RetrieveQuery,
        sequential_ids,
    )

    m = MemoryManager(InMemoryMemoryStore(), clock=ManualClock("2026-03-01T00:00:00.000Z"), ids=sequential_ids("x_"))
    dev = MemoryActor(tenant_id="t1", project_id="p1", principal="agent:developer", role=AgentRole.DEVELOPER)
    m.retrieve(RetrieveQuery(actor=dev, task_contract_ref="T-1", profile_id="developer.feature",
                             query=f"implement {SECRET}", token_budget=16000))
    [s] = [s for s in spans.get_finished_spans() if s.name == "memory.retrieve"]
    a = dict(s.attributes or {})
    assert a["msn.tenant_id"] == "t1" and a["msn.agent_role"] == "developer" and a["msn.memory.items"] == 0
    _no_content(spans)


def test_context_extractors_never_read_content() -> None:
    i = SimpleNamespace(actor=SimpleNamespace(tenant_id="t1"), agent_role="developer", context_profile="standard",
                        token_budget=1000, current_turn=2, template=None, tool_results=[SECRET], memory_query=SECRET,
                        task=SimpleNamespace(goal=SECRET))
    p = SimpleNamespace(tokens=10, slots=[SECRET], memory_ids=["m1"], dropped=[], digest="sha256:abc", nonce=SECRET)
    attrs = {**telemetry.safe_attrs(telemetry._context_attrs(None, i)), **telemetry.safe_attrs(telemetry._context_result(p))}
    assert attrs["msn.context.tool_results"] == 1 and attrs["msn.context.slots"] == 1
    assert SECRET not in str(attrs)


def test_safe_attrs_drops_containers_and_truncates() -> None:
    out = telemetry.safe_attrs({"a": "x" * 500, "b": [SECRET], "c": {"k": SECRET}, "d": None, "e": 3, "f": True})
    assert len(out["a"]) == 128 and "b" not in out and "c" not in out and "d" not in out and out["e"] == 3


# ---------------------------------------------------------------- HTTP: /metrics + FastAPI spans
def test_metrics_endpoint_and_fastapi_spans_redact_query(spans: InMemorySpanExporter) -> None:
    from fastapi.testclient import TestClient

    from msn_ai.http_api import create_app

    class Deps:
        memory_manager = None
        skill_registry = None
        platform_auth = None

    c = TestClient(create_app(Deps()))
    r = c.get("/metrics")
    assert r.status_code == 200 and "msn_ai_llm_calls_total" in r.text and "msn_ai_judgments_total" in r.text
    assert "msn_ai_retrieval_duration_seconds" in r.text and "msn_ai_groundedness_verdicts_total" in r.text
    assert c.get(f"/v1/memory?q={SECRET}").status_code in (401, 403)
    server = [s for s in spans.get_finished_spans() if s.kind is trace.SpanKind.SERVER]
    assert server, "FastAPI server span expected when tracing is on"
    assert not any("/metrics" in str(dict(s.attributes or {})) for s in server), "probes are not traced"
    _no_content(spans)
