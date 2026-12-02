"""OpenTelemetry tracing of the Model Gateway (opt-in, zero-cost when off).

Enabled only when ``OTEL_EXPORTER_OTLP_ENDPOINT`` (or ``OTEL_EXPORTER_OTLP_TRACES_ENDPOINT``) is set: an SDK
TracerProvider with a batch OTLP exporter (``OTEL_EXPORTER_OTLP_PROTOCOL`` = ``http/protobuf`` (default) | ``grpc``),
W3C tracecontext + baggage propagation (the AI service's ``llm.complete`` span continues here through the
``traceparent`` header), FastAPI server spans, httpx client spans (LiteLLM → providers) and gRPC aio client spans
(guard ScanSecrets). Each inference request gets a ``mgw.<endpoint>`` span with tenant, requested model / tier, served
provider + deployment, attempts, failover, redaction count, tokens, cost, latency and outcome.

Privacy rule: never prompt, message, completion or embedding input text in span attributes (``safe_attrs``: scalars
only, strings truncated); query strings of HTTP spans are redacted.
"""
from __future__ import annotations

import contextlib
import logging
import os
import threading
import time
from collections.abc import AsyncIterator, Mapping
from typing import Any

from opentelemetry import trace

log = logging.getLogger("msn_model_gateway.tracing")

TRACER_NAME = "msn_model_gateway"
_ENABLED = False
_PROVIDER: Any = None
_LOCK = threading.Lock()
_INSTRUMENTED = False
_MAX_STR = 128


def tracing_configured() -> bool:
    return bool(os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "").strip()
                or os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "").strip())


def tracing_enabled() -> bool:
    return _ENABLED


def _exporter() -> Any:
    proto = (os.environ.get("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL") or os.environ.get("OTEL_EXPORTER_OTLP_PROTOCOL")
             or "http/protobuf").strip().lower()
    if proto == "grpc":
        from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import (
            OTLPSpanExporter as GrpcExporter,
        )

        return GrpcExporter()
    if proto in ("http/protobuf", "http"):
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import (
            OTLPSpanExporter as HttpExporter,
        )

        return HttpExporter()
    raise ValueError(f"OTEL_EXPORTER_OTLP_PROTOCOL {proto!r} not supported (grpc | http/protobuf)")


def init_tracing(service_name: str = "model-gateway", *, exporter: Any = None, instrument_libraries: bool = True) -> bool:
    """Install tracing when configured (or with an explicit `exporter`, e.g. InMemorySpanExporter in tests). Idempotent."""
    global _ENABLED, _PROVIDER
    with _LOCK:
        if _ENABLED:
            return True
        if exporter is None and not tracing_configured():
            return False
        from opentelemetry.baggage.propagation import W3CBaggagePropagator
        from opentelemetry.propagate import set_global_textmap
        from opentelemetry.propagators.composite import CompositePropagator
        from opentelemetry.sdk.resources import OTELResourceDetector, Resource
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import (
            BatchSpanProcessor,
            SimpleSpanProcessor,
        )
        from opentelemetry.trace.propagation.tracecontext import (
            TraceContextTextMapPropagator,
        )

        res = Resource.create({"service.name": service_name, "service.namespace": "msn-aisdlc"})
        env = OTELResourceDetector().detect()
        if os.environ.get("OTEL_SERVICE_NAME"):
            env = env.merge(Resource({"service.name": os.environ["OTEL_SERVICE_NAME"]}))
        provider = TracerProvider(resource=res.merge(env))  # sampler: OTEL_TRACES_SAMPLER (SDK default)
        provider.add_span_processor(SimpleSpanProcessor(exporter) if exporter is not None
                                    else BatchSpanProcessor(_exporter()))
        if isinstance(trace.get_tracer_provider(), trace.ProxyTracerProvider):
            trace.set_tracer_provider(provider)  # once per process; tracer() always uses the latest provider
        set_global_textmap(CompositePropagator([TraceContextTextMapPropagator(), W3CBaggagePropagator()]))
        _PROVIDER, _ENABLED = provider, True
    if instrument_libraries:
        _instrument_libraries()
    log.info("opentelemetry tracing enabled (service=%s)", service_name)
    return True


def _instrument_libraries() -> None:
    global _INSTRUMENTED
    if _INSTRUMENTED:
        return
    _INSTRUMENTED = True
    try:
        from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor

        HTTPXClientInstrumentor().instrument()
    except Exception as exc:  # noqa: BLE001 - tracing must never break the gateway
        log.warning("httpx instrumentation unavailable: %s", exc)
    try:
        from opentelemetry.instrumentation.grpc import GrpcAioInstrumentorClient

        GrpcAioInstrumentorClient().instrument()
    except Exception as exc:  # noqa: BLE001
        log.warning("grpc aio instrumentation unavailable: %s", exc)


def shutdown_tracing() -> None:
    """Flush pending spans (safe when tracing is off)."""
    global _ENABLED, _PROVIDER
    with _LOCK:
        p, _PROVIDER, _ENABLED = _PROVIDER, None, False
    if p is not None:
        try:
            p.force_flush(5000)
            p.shutdown()
        except Exception as exc:  # noqa: BLE001
            log.warning("trace flush failed: %s", exc)


def flush_tracing() -> None:
    """Export pending spans now (app lifespan end; the provider also shuts down at interpreter exit)."""
    p = _PROVIDER
    if p is not None:
        try:
            p.force_flush(5000)
        except Exception as exc:  # noqa: BLE001
            log.warning("trace flush failed: %s", exc)


def _strip_query(span: Any, scope: Mapping[str, Any]) -> None:
    if span is None or not span.is_recording() or not scope.get("query_string"):
        return
    for key in ("http.target", "url.query", "http.url", "url.full"):
        span.set_attribute(key, str(scope.get("path", "")) if key == "http.target" else "[redacted]")


def instrument_fastapi(app: Any) -> None:
    """Server spans for the FastAPI app (no-op when off); health/metrics probes excluded."""
    if not _ENABLED:
        return
    try:
        from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

        FastAPIInstrumentor.instrument_app(app, excluded_urls="healthz,readyz,metrics", server_request_hook=_strip_query,
                                           tracer_provider=_PROVIDER)
    except Exception as exc:  # noqa: BLE001
        log.warning("fastapi instrumentation unavailable: %s", exc)


def tracer() -> trace.Tracer:
    p = _PROVIDER
    return p.get_tracer(TRACER_NAME) if p is not None else trace.get_tracer(TRACER_NAME)


def safe_attrs(attrs: Mapping[str, Any] | None) -> dict[str, Any]:
    """Scalars only (strings truncated to 128 chars); None and containers are dropped."""
    out: dict[str, Any] = {}
    for k, v in (attrs or {}).items():
        if v is None:
            continue
        if isinstance(v, bool | int | float):
            out[k] = v
        elif isinstance(v, str):
            out[k] = v[:_MAX_STR]
    return out


def annotate(attrs: Mapping[str, Any], span: Any = None) -> None:
    """Attributes on `span` (default: the current span); no-op when off or not recording."""
    if not _ENABLED:
        return
    span = span or trace.get_current_span()
    if span.is_recording():
        span.set_attributes(safe_attrs(attrs))


@contextlib.asynccontextmanager
async def request_span(endpoint: str, tenant_id: str, requested: str) -> AsyncIterator[Any]:
    """`mgw.<endpoint>` span around one inference request (yields the span, or None when tracing is off)."""
    if not _ENABLED:
        yield None
        return
    t0 = time.perf_counter()
    with tracer().start_as_current_span(f"mgw.{endpoint}", kind=trace.SpanKind.INTERNAL, record_exception=False,
                                        set_status_on_exception=False,
                                        attributes=safe_attrs({"msn.endpoint": endpoint, "msn.tenant_id": tenant_id,
                                                               "gen_ai.request.model": requested})) as span:
        try:
            yield span
        except BaseException as exc:
            span.set_attribute("error.type", type(exc).__name__)
            status = getattr(exc, "status", None)
            if isinstance(status, int):
                span.set_attribute("http.response.status_code", status)
                code = getattr(exc, "code", "")
                span.set_attribute("msn.error_code", str(code)[:64])
            span.set_attribute("msn.outcome", "error")
            span.set_status(trace.Status(trace.StatusCode.ERROR, type(exc).__name__))
            raise
        finally:
            span.set_attribute("msn.latency_ms", round((time.perf_counter() - t0) * 1000, 1))


def trace_ids(headers: Mapping[str, str]) -> dict[str, str]:
    """`trace_id` / `span_id` of the current request for log correlation (prompt log rows): the active span when
    tracing is on (it continues the caller's trace), else the inbound W3C `traceparent` header. Empty when neither."""
    ctx = trace.get_current_span().get_span_context()
    if ctx.is_valid:
        return {"trace_id": format(ctx.trace_id, "032x"), "span_id": format(ctx.span_id, "016x")}
    tp = (headers.get("traceparent") or "").strip().lower()
    parts = tp.split("-")
    if len(parts) == 4 and len(parts[1]) == 32 and len(parts[2]) == 16 and all(c in "0123456789abcdef" for c in parts[1] + parts[2]) \
            and parts[1] != "0" * 32:
        return {"trace_id": parts[1], "span_id": parts[2]}
    return {}
