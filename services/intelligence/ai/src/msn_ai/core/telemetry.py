"""OpenTelemetry tracing (opt-in, zero-cost when off) + Prometheus metrics of the intelligence service.

Tracing is enabled only when ``OTEL_EXPORTER_OTLP_ENDPOINT`` (or ``OTEL_EXPORTER_OTLP_TRACES_ENDPOINT``) is set:
``init_tracing()`` installs an SDK TracerProvider with a batch OTLP exporter (``OTEL_EXPORTER_OTLP_PROTOCOL`` =
``http/protobuf`` (default) | ``grpc``), W3C tracecontext + baggage propagation, and instruments the gRPC server and
clients (so trace context flows platform/orchestrator → ai → harness/tool-gateway/guard) and httpx (LiteLLM → Model
Gateway). ``instrument_fastapi(app)`` instruments the HTTP API. When tracing is off nothing is installed and
``traced`` functions run with no span bookkeeping at all.

Privacy rule: span attributes are identifiers, counts, tiers, verdicts and latencies — never prompt, query, memory,
evidence, tool or claim text. ``safe_attrs`` drops anything that is not a scalar and truncates long strings.

Metrics (``METRICS``, served at ``GET /metrics`` of the HTTP API) are always on: they are cheap, label-bounded
counters/histograms in a dedicated prometheus_client registry.
"""
from __future__ import annotations

import contextlib
import functools
import logging
import os
import threading
import time
from collections.abc import Callable, Iterator, Mapping
from typing import Any, ParamSpec, TypeVar

from opentelemetry import trace
from prometheus_client import CollectorRegistry, Counter, Histogram, generate_latest

log = logging.getLogger("msn_ai.telemetry")

P = ParamSpec("P")
R = TypeVar("R")

TRACER_NAME = "msn_ai"
_ENABLED = False
_PROVIDER: Any = None
_LOCK = threading.Lock()
_MAX_STR = 128


# ====================================================================== tracing
def tracing_configured() -> bool:
    return bool(os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "").strip()
                or os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "").strip())


def tracing_enabled() -> bool:
    return _ENABLED


def _resource(service_name: str) -> Any:
    from opentelemetry.sdk.resources import OTELResourceDetector, Resource

    base = Resource.create({"service.name": service_name, "service.namespace": "msn-aisdlc"})
    # OTEL_SERVICE_NAME / OTEL_RESOURCE_ATTRIBUTES override the defaults
    env = OTELResourceDetector().detect()
    if os.environ.get("OTEL_SERVICE_NAME"):
        env = env.merge(Resource({"service.name": os.environ["OTEL_SERVICE_NAME"]}))
    return base.merge(env)


def _exporter() -> Any:
    proto = (os.environ.get("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL") or os.environ.get("OTEL_EXPORTER_OTLP_PROTOCOL")
             or "http/protobuf").strip().lower()
    if proto == "grpc":
        from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import OTLPSpanExporter as GrpcExporter

        return GrpcExporter()  # endpoint / headers / TLS from the standard OTEL_EXPORTER_OTLP_* env
    if proto in ("http/protobuf", "http"):
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter as HttpExporter

        return HttpExporter()
    raise ValueError(f"OTEL_EXPORTER_OTLP_PROTOCOL {proto!r} not supported (grpc | http/protobuf)")


def init_tracing(service_name: str = "msn-ai", *, exporter: Any = None, instrument_libraries: bool = True) -> bool:
    """Install tracing when configured (or when an explicit `exporter` is given — tests pass an InMemorySpanExporter,
    exported synchronously). Idempotent. Returns whether tracing is on."""
    global _ENABLED, _PROVIDER
    with _LOCK:
        if _ENABLED:
            return True
        if exporter is None and not tracing_configured():
            return False
        from opentelemetry.baggage.propagation import W3CBaggagePropagator
        from opentelemetry.propagate import set_global_textmap
        from opentelemetry.propagators.composite import CompositePropagator
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor, SimpleSpanProcessor
        from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

        provider = TracerProvider(resource=_resource(service_name))  # sampler: OTEL_TRACES_SAMPLER (SDK default)
        if exporter is not None:
            provider.add_span_processor(SimpleSpanProcessor(exporter))
        else:
            provider.add_span_processor(BatchSpanProcessor(_exporter()))
        _set_provider(provider)
        set_global_textmap(CompositePropagator([TraceContextTextMapPropagator(), W3CBaggagePropagator()]))
        _PROVIDER = provider
        _ENABLED = True
    if instrument_libraries:
        _instrument_libraries()
    log.info("opentelemetry tracing enabled (service=%s)", service_name)
    return True


def _set_provider(provider: Any) -> None:
    """The global provider can be set once per process (library instrumentations use it); `tracer()` always uses the
    provider installed last, so tests may re-install with an in-memory exporter."""
    if isinstance(trace.get_tracer_provider(), trace.ProxyTracerProvider):
        trace.set_tracer_provider(provider)


_INSTRUMENTED = False


def _instrument_libraries() -> None:
    """gRPC server + client and httpx auto-instrumentation (process-wide; call before servers/channels are built)."""
    global _INSTRUMENTED
    if _INSTRUMENTED:
        return
    _INSTRUMENTED = True
    try:
        from opentelemetry.instrumentation.grpc import GrpcInstrumentorClient, GrpcInstrumentorServer

        GrpcInstrumentorServer().instrument()
        GrpcInstrumentorClient().instrument()
    except Exception as exc:  # noqa: BLE001 - tracing must never break the service
        log.warning("grpc instrumentation unavailable: %s", exc)
    try:
        from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor

        HTTPXClientInstrumentor().instrument()
    except Exception as exc:  # noqa: BLE001
        log.warning("httpx instrumentation unavailable: %s", exc)


def shutdown_tracing() -> None:
    """Flush pending spans and stop exporting (safe when tracing is off)."""
    global _ENABLED, _PROVIDER
    with _LOCK:
        p, _PROVIDER, _ENABLED = _PROVIDER, None, False
    if p is not None:
        try:
            p.force_flush(5000)
            p.shutdown()
        except Exception as exc:  # noqa: BLE001
            log.warning("trace flush failed: %s", exc)


_EXCLUDED_URLS = "healthz,readyz,metrics"


def _strip_query(span: Any, scope: Mapping[str, Any]) -> None:
    """Query strings may carry search text (/v1/memory?q=…): keep only the path on server spans."""
    if span is None or not span.is_recording() or not scope.get("query_string"):
        return
    path = str(scope.get("path", ""))
    for key in ("http.target", "url.query", "http.url", "url.full"):
        span.set_attribute(key, path if key in ("http.target",) else "[redacted]")


def instrument_fastapi(app: Any) -> None:
    """FastAPI/Starlette server spans (no-op when tracing is off). Health/metrics probes are excluded."""
    if not _ENABLED:
        return
    try:
        from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

        FastAPIInstrumentor.instrument_app(app, excluded_urls=_EXCLUDED_URLS, server_request_hook=_strip_query,
                                           tracer_provider=_PROVIDER)
    except Exception as exc:  # noqa: BLE001
        log.warning("fastapi instrumentation unavailable: %s", exc)


def tracer() -> trace.Tracer:
    p = _PROVIDER
    return p.get_tracer(TRACER_NAME) if p is not None else trace.get_tracer(TRACER_NAME)


def safe_attrs(attrs: Mapping[str, Any] | None) -> dict[str, Any]:
    """Scalars only (str truncated to 128 chars); None and containers are dropped — content never reaches a span."""
    out: dict[str, Any] = {}
    for k, v in (attrs or {}).items():
        if v is None:
            continue
        if isinstance(v, bool | int | float):
            out[k] = v
        elif isinstance(v, str):
            out[k] = v[:_MAX_STR]
        elif hasattr(v, "value") and isinstance(v.value, str):  # Enum
            out[k] = v.value[:_MAX_STR]
    return out


def set_span_attrs(**attrs: Any) -> None:
    """Add attributes to the current span (no-op when tracing is off or no span is recording)."""
    if not _ENABLED:
        return
    span = trace.get_current_span()
    if span.is_recording():
        span.set_attributes(safe_attrs(attrs))


def _observe(observe: Callable[[Any], None] | None, out: Any) -> None:
    if observe is not None:
        try:
            observe(out)
        except Exception as exc:  # noqa: BLE001 - metrics must never break the call
            log.debug("metric observation failed: %s", exc)


def traced(name: str, *, attrs: Callable[..., Mapping[str, Any]] | None = None,
           result: Callable[[Any], Mapping[str, Any]] | None = None,
           observe: Callable[[Any], None] | None = None) -> Callable[[Callable[P, R]], Callable[P, R]]:
    """Run the function in a span `name` when tracing is on. `attrs(*args, **kwargs)` gives start attributes and
    `result(return_value)` end attributes — both must return identifiers/counts/verdicts only (passed through
    `safe_attrs`). Exceptions are recorded by type only (messages may echo content). Off ⇒ a plain call.
    `observe(return_value)` (metrics) runs whether tracing is on or not."""

    def deco(fn: Callable[P, R]) -> Callable[P, R]:
        @functools.wraps(fn)
        def wrapper(*args: P.args, **kwargs: P.kwargs) -> R:
            if not _ENABLED:
                out0 = fn(*args, **kwargs)
                _observe(observe, out0)
                return out0
            try:
                start = safe_attrs(attrs(*args, **kwargs)) if attrs else {}
            except Exception:  # noqa: BLE001 - attribute extraction must never break the call
                start = {}
            with tracer().start_as_current_span(name, attributes=start, record_exception=False,
                                                set_status_on_exception=False) as span:
                try:
                    out = fn(*args, **kwargs)
                except BaseException as exc:
                    span.set_attribute("error.type", type(exc).__name__)
                    span.set_status(trace.Status(trace.StatusCode.ERROR, type(exc).__name__))
                    raise
                if result is not None and span.is_recording():
                    try:
                        span.set_attributes(safe_attrs(result(out)))
                    except Exception as exc:  # noqa: BLE001 - attribute extraction must never break the call
                        log.debug("span result attributes failed: %s", exc)
                _observe(observe, out)
                return out

        return wrapper

    return deco


# ====================================================================== metrics
_LATENCY_BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120)


class AiMetrics:
    """Prometheus metrics of the intelligence service (own registry; label values are bounded enums/tiers)."""

    def __init__(self, registry: CollectorRegistry | None = None) -> None:
        r = self.registry = registry or CollectorRegistry()
        self.llm_calls = Counter("msn_ai_llm_calls_total", "LLM calls through the Model Gateway by tier, model and outcome",
                                 ["tier", "model", "outcome"], registry=r)
        self.llm_tokens = Counter("msn_ai_llm_tokens_total", "LLM tokens by tier and type (input, output)",
                                  ["tier", "type"], registry=r)
        self.llm_cost = Counter("msn_ai_llm_cost_usd_total", "LLM cost in USD reported by the gateway, by tier", ["tier"],
                                registry=r)
        self.llm_latency = Histogram("msn_ai_llm_call_duration_seconds", "LLM call latency by tier and outcome",
                                     ["tier", "outcome"], buckets=_LATENCY_BUCKETS, registry=r)
        self.judgments = Counter("msn_ai_judgments_total", "Decision Plane judgments by point, mode, decided_by and "
                                 "rule/model agreement (agree | disagree | none)",
                                 ["point", "mode", "decided_by", "agreement"], registry=r)
        self.retrieval_latency = Histogram("msn_ai_retrieval_duration_seconds", "Retrieval latency by kind "
                                           "(memory | rag | context)", ["kind", "outcome"], buckets=_LATENCY_BUCKETS,
                                           registry=r)
        self.rag_results = Counter("msn_ai_rag_searches_total", "RAG searches by reranker and evidence sufficiency",
                                   ["reranker", "sufficient"], registry=r)
        self.groundedness = Counter("msn_ai_groundedness_verdicts_total", "Groundedness reports by mode and verdict "
                                    "(grounded | ungrounded | empty)", ["mode", "verdict"], registry=r)
        self.claim_verdicts = Counter("msn_ai_claim_verdicts_total", "Per-claim groundedness verdicts by verdict and "
                                      "decided_by", ["verdict", "decided_by"], registry=r)

    def render(self) -> bytes:
        return generate_latest(self.registry)


METRICS = AiMetrics()


class _LlmCall:
    def __init__(self) -> None:
        self.model, self.tokens_in, self.tokens_out, self.usd, self.ok = "", 0, 0, 0.0, False

    def done(self, model: str, tokens_in: int, tokens_out: int, usd: float) -> None:
        self.model, self.tokens_in, self.tokens_out, self.usd, self.ok = model or "", tokens_in, tokens_out, usd, True


@contextlib.contextmanager
def llm_call(tier: str, *, tenant_id: str = "", task_id: str = "", agent_role: str = "", max_tokens: int = 0,
             structured: bool = False) -> Iterator[_LlmCall]:
    """Span `llm.complete` + msn_ai_llm_* metrics around one Model Gateway call. Attributes: tier, model, tokens, cost,
    latency, outcome (GenAI semantic-convention names where they exist) — never message text."""
    rec = _LlmCall()
    t0 = time.perf_counter()
    cm: Any = (tracer().start_as_current_span(
        "llm.complete", record_exception=False, set_status_on_exception=False,
        attributes=safe_attrs({"gen_ai.operation.name": "chat", "gen_ai.request.model": f"msn-{tier}",
                               "msn.model_tier": tier, "msn.tenant_id": tenant_id, "msn.task_id": task_id,
                               "msn.agent_role": agent_role, "gen_ai.request.max_tokens": max_tokens,
                               "msn.structured": structured}))
               if _ENABLED else contextlib.nullcontext(None))
    with cm as span:
        err = ""
        try:
            yield rec
        except BaseException as exc:
            err = type(exc).__name__
            raise
        finally:
            elapsed = time.perf_counter() - t0
            outcome = "ok" if rec.ok and not err else "error"
            METRICS.llm_calls.labels(tier, rec.model[:64], outcome).inc()
            METRICS.llm_latency.labels(tier, outcome).observe(elapsed)
            if rec.ok:
                METRICS.llm_tokens.labels(tier, "input").inc(max(0, rec.tokens_in))
                METRICS.llm_tokens.labels(tier, "output").inc(max(0, rec.tokens_out))
                if rec.usd > 0:
                    METRICS.llm_cost.labels(tier).inc(rec.usd)
            if span is not None and span.is_recording():
                span.set_attributes(safe_attrs({"msn.outcome": outcome, "msn.latency_ms": round(elapsed * 1000, 1),
                                                "gen_ai.response.model": rec.model, "gen_ai.usage.input_tokens": rec.tokens_in,
                                                "gen_ai.usage.output_tokens": rec.tokens_out, "msn.cost_usd": rec.usd}))
                if err:
                    span.set_attribute("error.type", err)
                    span.set_status(trace.Status(trace.StatusCode.ERROR, err))


def timed_retrieval(kind: str) -> Callable[[Callable[P, R]], Callable[P, R]]:
    """Observe `msn_ai_retrieval_duration_seconds{kind, outcome}` around a retrieval function."""

    def deco(fn: Callable[P, R]) -> Callable[P, R]:
        @functools.wraps(fn)
        def wrapper(*args: P.args, **kwargs: P.kwargs) -> R:
            t0 = time.perf_counter()
            outcome = "error"
            try:
                out = fn(*args, **kwargs)
                outcome = "ok"
                return out
            finally:
                METRICS.retrieval_latency.labels(kind, outcome).observe(time.perf_counter() - t0)

        return wrapper

    return deco


# ====================================================================== ready-made instrumentation
# Attribute extractors for the instrumented functions: duck-typed (no imports of the domain packages), identifiers /
# counts / verdicts only. Each is applied as one decorator line on the domain function.
def _val(x: Any) -> Any:
    return getattr(x, "value", x)


def _len(x: Any) -> int:
    try:
        return len(x or ())
    except TypeError:
        return 0


def _memory_retrieve_attrs(_self: Any, q: Any, *_: Any, **__: Any) -> dict[str, Any]:
    a = getattr(q, "actor", None)
    return {"msn.tenant_id": getattr(a, "tenant_id", ""), "msn.agent_role": _val(getattr(a, "role", "")),
            "msn.memory.profile_id": getattr(q, "profile_id", ""), "msn.token_budget": getattr(q, "token_budget", 0),
            "msn.task_type": getattr(q, "task_type", None), "msn.memory.shadow_only": getattr(q, "shadow_only", False),
            "msn.memory.temporal": getattr(q, "as_of", None) is not None}


def _memory_retrieve_result(r: Any) -> dict[str, Any]:
    return {"msn.memory.items": _len(getattr(r, "items", ())), "msn.memory.shadow": _len(getattr(r, "shadow", ())),
            "msn.memory.conflicts": _len(getattr(r, "conflicts", ())), "msn.memory.stale": _len(getattr(r, "stale", ())),
            "msn.memory.abstained": getattr(r, "abstained", False),
            "msn.memory.missing_required": _len(getattr(r, "missing_required", ())),
            "msn.memory.tokens_used": getattr(r, "tokens_used", 0), "msn.memory.budget": getattr(r, "memory_budget", 0)}


def _context_attrs(_self: Any, i: Any, *_: Any, **__: Any) -> dict[str, Any]:
    a = getattr(i, "actor", None)
    return {"msn.tenant_id": getattr(a, "tenant_id", ""), "msn.agent_role": _val(getattr(i, "agent_role", "")),
            "msn.context.profile": _val(getattr(i, "context_profile", "")), "msn.token_budget": getattr(i, "token_budget", 0),
            "msn.turn": getattr(i, "current_turn", None), "msn.context.templated": getattr(i, "template", None) is not None,
            "msn.context.tool_results": _len(getattr(i, "tool_results", ()))}


def _context_result(p: Any) -> dict[str, Any]:
    return {"msn.context.tokens": getattr(p, "tokens", 0), "msn.context.slots": _len(getattr(p, "slots", ())),
            "msn.context.memories": _len(getattr(p, "memory_ids", ())), "msn.context.dropped": _len(getattr(p, "dropped", ())),
            "msn.context.digest": getattr(p, "digest", "")}


def _rag_search_attrs(_self: Any, tenant_id: str = "", _query: str = "", k: int = 10, kinds: Any = (),
                      task_id: str = "", **kw: Any) -> dict[str, Any]:
    return {"msn.tenant_id": kw.get("tenant_id", tenant_id), "msn.task_id": kw.get("task_id", task_id),
            "msn.rag.k": kw.get("k", k), "msn.rag.kinds": _len(kw.get("kinds", kinds))}


def _rerank_attrs(_query: str = "", hits: Any = (), reranker: Any = None, k: int = 0, **kw: Any) -> dict[str, Any]:
    rr = kw.get("reranker", reranker)
    return {"msn.tenant_id": kw.get("tenant_id", ""), "msn.task_id": kw.get("task_id", ""),
            "msn.rag.pool": _len(kw.get("hits", hits)), "msn.rag.k": kw.get("k", k),
            "msn.rag.reranker_impl": type(rr).__name__ if rr is not None else "off",
            "msn.rag.threshold": kw.get("threshold")}


def _rag_result(r: Any) -> dict[str, Any]:
    ev = getattr(r, "evidence", None)
    return {"msn.rag.hits": _len(getattr(r, "hits", ())), "msn.rag.retrieved": getattr(r, "retrieved", 0),
            "msn.rag.dropped": getattr(r, "dropped", 0), "msn.rag.reranker": getattr(r, "reranker", ""),
            "msn.rag.sufficient": getattr(ev, "sufficient", None)}


def _rag_observe(r: Any) -> None:
    ev = getattr(r, "evidence", None)
    METRICS.rag_results.labels(str(getattr(r, "reranker", "")), str(bool(getattr(ev, "sufficient", False))).lower()).inc()


def _decide_attrs(_self: Any, point: Any = None, _value: Any = None, tenant_id: str = "", subject_kind: str = "",
                  *_: Any, **kw: Any) -> dict[str, Any]:
    p = kw.get("point", point)
    return {"msn.judgment.point": p if isinstance(p, str) else getattr(p, "id", ""),
            "msn.tenant_id": kw.get("tenant_id", tenant_id), "msn.judgment.subject_kind": kw.get("subject_kind", subject_kind)}


def _agreement(r: Any) -> str:
    a = getattr(r, "agreed", None)
    return "none" if a is None else ("agree" if a else "disagree")


def _decide_result(r: Any) -> dict[str, Any]:
    return {"msn.judgment.point": getattr(r, "point_id", ""), "msn.judgment.mode": getattr(r, "mode", ""),
            "msn.judgment.decided_by": _val(getattr(r, "decided_by", "")), "msn.judgment.agreement": _agreement(r),
            "msn.judgment.vetoed": getattr(r, "vetoed", False),
            "msn.judgment.safety_regression": getattr(r, "safety_regression", False),
            "msn.judgment.model_error": bool(getattr(r, "model_error", "")), "msn.judgment.id": getattr(r, "judgment_id", "")}


def _decide_observe(r: Any) -> None:
    METRICS.judgments.labels(str(getattr(r, "point_id", "")), str(getattr(r, "mode", "")),
                             str(_val(getattr(r, "decided_by", ""))), _agreement(r)).inc()


def _grounded_attrs(self: Any, evidence: Any = (), *_: Any, **kw: Any) -> dict[str, Any]:
    return {"msn.tenant_id": kw.get("tenant_id", ""), "msn.task_id": kw.get("task_id", ""),
            "msn.groundedness.mode": getattr(self, "mode", ""), "msn.groundedness.evidence": _len(kw.get("evidence", evidence))}


def _grounded_result(r: Any) -> dict[str, Any]:
    claims = getattr(r, "claims", ())
    return {"msn.groundedness.grounded": getattr(r, "grounded", None), "msn.groundedness.score": getattr(r, "grounded_score", None),
            "msn.groundedness.claims": _len(claims), "msn.groundedness.ungrounded": _len(getattr(r, "ungrounded", ())),
            "msn.groundedness.model_calls": getattr(r, "model_calls", 0)}


def _grounded_observe(r: Any) -> None:
    claims = getattr(r, "claims", ()) or ()
    verdict = "empty" if getattr(r, "grounded_score", None) is None else ("grounded" if getattr(r, "grounded", False) else "ungrounded")
    METRICS.groundedness.labels(str(getattr(r, "mode", "")), verdict).inc()
    for c in claims:
        METRICS.claim_verdicts.labels(str(_val(getattr(c, "verdict", ""))), str(_val(getattr(c, "decided_by", "")))).inc()


def _compose(*decos: Callable[[Callable[P, R]], Callable[P, R]]) -> Callable[[Callable[P, R]], Callable[P, R]]:  # noqa: UP047
    def deco(fn: Callable[P, R]) -> Callable[P, R]:
        for d in reversed(decos):
            fn = d(fn)
        return fn

    return deco


#: memory.RetrievalEngine.retrieve
trace_memory_retrieve = _compose(timed_retrieval("memory"), traced("memory.retrieve", attrs=_memory_retrieve_attrs,
                                                                   result=_memory_retrieve_result))
#: context.ContextEngine.assemble
trace_context_assemble = _compose(timed_retrieval("context"), traced("context.assemble", attrs=_context_attrs,
                                                                     result=_context_result))
#: knowledge.KnowledgeService.search_with_evidence (hybrid retrieval → rerank → evidence check)
trace_rag_search = _compose(timed_retrieval("rag"), traced("rag.search", attrs=_rag_search_attrs, result=_rag_result,
                                                           observe=_rag_observe))
#: knowledge.rag.rerank.rerank_hits
trace_rag_rerank = traced("rag.rerank", attrs=_rerank_attrs, result=_rag_result)
#: decision.DecisionPlane.decide (judgment points)
trace_judgment = traced("judgment.decide", attrs=_decide_attrs, result=_decide_result, observe=_decide_observe)
#: verification.GroundednessVerifier.verify
trace_groundedness = traced("groundedness.verify", attrs=_grounded_attrs, result=_grounded_result,
                            observe=_grounded_observe)
