"""FastAPI surface of the MSN Model Gateway (port MSN_MODEL_GATEWAY_PORT, default 4000).

  POST /v1/chat/completions      OpenAI-compatible (stream: SSE)           service token | session token
  POST /v1/messages              Anthropic Messages passthrough/translation  service token | session token
  POST /v1/embeddings            OpenAI-compatible                         service token
  GET  /v1/models                tiers, logical models, deployments        service token | session token
  POST /v1/relay/session-tokens  mint sandbox session token (TTL ≤ 1h)     service token only
  GET  /admin/...                deployments + health, routing overrides, usage summary (admin.py)  service token only
  GET  /healthz /readyz /metrics
"""
from __future__ import annotations

import asyncio
import dataclasses
import json
import time
from collections.abc import Callable
from contextlib import asynccontextmanager
from typing import Any

import litellm
import structlog
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, PlainTextResponse, Response, StreamingResponse

from . import __version__
from .auth import Authenticator, AuthError, Principal
from .config import GatewayConfig, load_config
from .credentials import CredentialService, InMemoryCredentialStore, PgCredentialStore
from .envelope import EnvelopeError, load_keyring
from .modelstats import PgQualityStore, PgTaskOutcomes, QualityStore, TaskOutcomes
from .promptlog import InMemoryPromptLogStore, PgPromptLogStore, PromptLogger, PromptLogStore
from .admin import build_admin_router
from .gateway import Gateway, GatewayError, Result
from .metering import (
    EventSink,
    FallbackUsageStore,
    HttpEventSink,
    InMemoryUsageStore,
    LogEventSink,
    NatsEventSink,
    RedisUsageStore,
    UsageStore,
)
from .metrics import GatewayMetrics
from .tracing import flush_tracing, init_tracing, instrument_fastapi, trace_ids
from .persistence import (
    InMemoryOverrideStore,
    InMemoryUsageLedger,
    OverrideStore,
    PgOverrideStore,
    PgUsageLedger,
    UsageLedger,
)
from .redaction import GrpcGuardScanner, Redactor
from .settings import Settings, get_settings

log = structlog.get_logger(__name__)
INFERENCE_PATHS = {"/v1/chat/completions": "openai", "/v1/messages": "anthropic", "/v1/embeddings": "openai"}
SESSION_ALLOWED = {"/v1/chat/completions", "/v1/messages", "/v1/models"}
#: usage-ledger attribution headers (data for FinOps, never used for authorization)
ATTRIBUTION_HEADERS = {"x-msn-agent-role": "agent_role", "x-msn-project-id": "project_id", "x-msn-run-id": "run_id"}


def error_response(fmt: str, status: int, code: str, message: str, headers: dict[str, str] | None = None) -> JSONResponse:
    if fmt == "anthropic":
        body: dict[str, Any] = {"type": "error", "error": {"type": code, "message": message}}
    else:
        body = {"error": {"message": message, "type": code, "code": status}}
    return JSONResponse(body, status_code=status, headers=headers)


def _event_sink(s: Settings) -> EventSink:
    sinks: list[EventSink] = [LogEventSink()]
    if s.model_gateway_events_url:
        sinks.append(HttpEventSink(s.model_gateway_events_url))
    if s.model_gateway_events_nats and s.nats_url:
        sinks.append(NatsEventSink(s.nats_url))
    from .metering import CompositeEventSink

    return CompositeEventSink(sinks)


def _usage_store(s: Settings) -> UsageStore:
    if s.model_gateway_redis_enabled and s.redis_url:
        return FallbackUsageStore(RedisUsageStore(s.redis_url))
    return InMemoryUsageStore()


def _persistence(s: Settings, metrics: GatewayMetrics) -> tuple[UsageLedger, OverrideStore]:
    if s.model_gateway_persistence == "memory":
        return InMemoryUsageLedger(), InMemoryOverrideStore()
    ledger_errors = metrics.registry.counter("msn_mgw_ledger_errors_total", "Usage ledger writes that failed")
    return (PgUsageLedger(s.database_url, on_error=lambda: ledger_errors.inc({})),
            PgOverrideStore(s.database_url, ttl_s=s.model_gateway_override_ttl_s))


def _prompt_logger(s: Settings, metrics: GatewayMetrics, redactor: Redactor, clock: Callable[[], float],
                   environ: dict[str, str] | None, store: PromptLogStore | None) -> PromptLogger | None:
    """Opt-in prompt log: needs the envelope KEK (encryption at rest); without one it is unavailable, never plaintext."""
    try:
        ring = load_keyring(environ, s.env)
    except EnvelopeError as e:
        log.warning("prompt log unavailable: no key-encryption key", error=str(e))
        return None
    if store is None:
        store = InMemoryPromptLogStore() if s.model_gateway_persistence == "memory" else PgPromptLogStore(s.database_url)
    errors = metrics.registry.counter("msn_mgw_prompt_log_errors_total", "Prompt log writes that failed")
    logged = metrics.registry.counter("msn_mgw_prompt_logs_total", "Calls stored in the opt-in prompt log")
    return PromptLogger(store, ring, redactor, clock, settings_ttl_s=s.model_gateway_override_ttl_s,
                        on_error=lambda: errors.inc({}), on_logged=lambda t: logged.inc({"tenant": t}))


async def _purge_loop(pl: PromptLogger, interval_s: float) -> None:
    """Retention: delete expired prompt log rows (all tenants; RLS policy `purge_expired`) every `interval_s`."""
    while True:
        n = await pl.purge()
        if n:
            log.info("prompt log purge", deleted=n)
        await asyncio.sleep(interval_s)


def create_app(settings: Settings | None = None, config: GatewayConfig | None = None, *, usage: UsageStore | None = None,
               events: EventSink | None = None, redactor: Redactor | None = None, clock: Callable[[], float] = time.time,
               environ: dict[str, str] | None = None, ledger: UsageLedger | None = None,
               overrides: OverrideStore | None = None, credentials: CredentialService | None = None,
               prompt_log_store: PromptLogStore | None = None, quality: QualityStore | None = None,
               task_outcomes: TaskOutcomes | None = None) -> FastAPI:
    s = settings or get_settings()
    if s.model_gateway_httpx_transport:
        litellm.disable_aiohttp_transport = True
    cfg = config or load_config(s.model_gateway_config_json, s.model_gateway_config_file, s.model_gateway_tenants_json)
    # Unknown tenants get `default_tenant` only when explicitly allowed; local dev (no config override) allows them.
    allow_unknown = s.model_gateway_allow_unknown_tenants
    if allow_unknown is None and config is None and s.env == "local" and not (s.model_gateway_config_json or s.model_gateway_config_file):
        allow_unknown = True
    if allow_unknown is not None:
        cfg = cfg.model_copy(update={"allow_unknown_tenants": allow_unknown})
    service_tokens = s.service_tokens()
    if not service_tokens:
        log.warning("no service tokens configured (MSN_MODEL_GATEWAY_SERVICE_TOKENS); only session tokens can call")
    auth = Authenticator(service_tokens, s.token_keys())
    metrics = GatewayMetrics()
    guard = GrpcGuardScanner(s.guard_addr, s.model_gateway_guard_timeout_s) if s.guard_addr else None
    if ledger is None or overrides is None:
        d_ledger, d_overrides = _persistence(s, metrics)
        ledger, overrides = ledger or d_ledger, overrides or d_overrides
    if credentials is None:
        store = InMemoryCredentialStore() if s.model_gateway_persistence == "memory" else PgCredentialStore(s.database_url)
        credentials = CredentialService(store, load_keyring(environ, s.env), ttl_s=s.model_gateway_override_ttl_s,
                                        require_approval=s.env in ("staging", "prod"))
    red = redactor or Redactor(guard)
    prompt_log = _prompt_logger(s, metrics, red, clock, environ, prompt_log_store)
    gw = Gateway(cfg, usage=usage or _usage_store(s), events=events or _event_sink(s), redactor=red,
                 metrics=metrics, clock=clock, environ=environ, ledger=ledger, overrides=overrides, credentials=credentials,
                 prompt_log=prompt_log)
    if quality is not None:
        gw.quality = quality
    elif s.model_gateway_persistence == "postgres":
        gw.quality = PgQualityStore(s.database_url)
    if task_outcomes is not None:
        gw.task_outcomes = task_outcomes
    elif s.model_gateway_persistence == "postgres":
        gw.task_outcomes = PgTaskOutcomes(s.database_url)
    state = {"draining": False}

    @asynccontextmanager
    async def lifespan(_: FastAPI):  # type: ignore[no-untyped-def]
        log.info("model gateway started", version=__version__, deployments=len(gw.catalog.all_candidates()),
                 configured_providers=sorted(gw.catalog.configured or []), guard=bool(guard))
        purge_task = None
        if prompt_log is not None and s.model_gateway_prompt_log_purge_interval_s > 0:
            purge_task = asyncio.create_task(_purge_loop(prompt_log, s.model_gateway_prompt_log_purge_interval_s))
        yield
        state["draining"] = True
        if purge_task is not None:
            purge_task.cancel()
        for res in (gw.usage, *getattr(gw.events, "sinks", []), guard, gw.ledger, gw.overrides, getattr(credentials, "store", None),
                    getattr(prompt_log, "store", None), gw.quality, gw.task_outcomes):
            closer = getattr(getattr(res, "primary", res), "close", None)
            if closer:
                try:
                    await closer()
                except Exception:  # noqa: BLE001
                    pass
        flush_tracing()  # export pending spans before exit (no-op when tracing is off)

    app = FastAPI(title="MSN Model Gateway", version=__version__, lifespan=lifespan)
    # OpenTelemetry: only when OTEL_EXPORTER_OTLP_ENDPOINT is set (idempotent; spans carry no message content)
    init_tracing("model-gateway")
    instrument_fastapi(app)
    app.state.gateway = gw
    app.state.auth = auth
    app.state.settings = s

    def principal_for(request: Request, fmt: str) -> Principal | JSONResponse:
        headers = {k.lower(): v for k, v in request.headers.items()}
        try:
            p = auth.authenticate(headers, int(clock()))
        except AuthError as e:
            metrics.denials.inc({"tenant": headers.get("x-msn-tenant-id", ""), "reason": "auth"})
            return error_response(fmt, e.status, e.code, e.message)
        if p.kind == "session" and request.url.path not in SESSION_ALLOWED:
            return error_response(fmt, 403, "permission_error", "session tokens may only call the inference endpoints")
        extra = {k: headers[h][:128] for h, k in ATTRIBUTION_HEADERS.items() if headers.get(h)}
        extra.update(trace_ids(headers))  # prompt log ↔ trace correlation (never used for authorization)
        return dataclasses.replace(p, extra={**p.extra, **extra}) if extra else p

    async def read_json(request: Request, fmt: str) -> dict[str, Any] | JSONResponse:
        raw = await request.body()
        if len(raw) > cfg.max_body_bytes:
            return error_response(fmt, 413, "request_too_large", "request body too large")
        try:
            body = json.loads(raw or b"{}")
        except ValueError:
            return error_response(fmt, 400, "invalid_request_error", "body must be JSON")
        if not isinstance(body, dict):
            return error_response(fmt, 400, "invalid_request_error", "body must be a JSON object")
        return body

    def respond(result: Result) -> Response:
        if result.stream is not None:
            return StreamingResponse(result.stream, media_type="text/event-stream",
                                     headers={"cache-control": "no-cache", "x-accel-buffering": "no", **result.headers})
        return JSONResponse(result.body, headers=result.headers)

    async def inference(request: Request, op: str) -> Response:
        fmt = INFERENCE_PATHS[request.url.path]
        p = principal_for(request, fmt)
        if isinstance(p, JSONResponse):
            return p
        body = await read_json(request, fmt)
        if isinstance(body, JSONResponse):
            return body
        try:
            if op == "chat":
                result = await gw.chat_completions(p, body)
            elif op == "messages":
                result = await gw.messages(p, body, request.headers.get("anthropic-beta"))
            else:
                if p.kind != "service":
                    return error_response(fmt, 403, "permission_error", "embeddings require a service token")
                result = await gw.embeddings(p, body)
        except GatewayError as e:
            return error_response(fmt, e.status, e.code, e.message, e.headers)
        except Exception as e:  # noqa: BLE001
            log.exception("gateway error", error=str(e)[:300])
            return error_response(fmt, 500, "api_error", "internal error")
        return respond(result)

    @app.post("/v1/chat/completions")
    async def chat_completions(request: Request) -> Response:
        return await inference(request, "chat")

    @app.post("/v1/messages")
    async def messages(request: Request) -> Response:
        return await inference(request, "messages")

    @app.post("/v1/embeddings")
    async def embeddings(request: Request) -> Response:
        return await inference(request, "embeddings")

    @app.get("/v1/models")
    async def models(request: Request) -> Response:
        p = principal_for(request, "openai")
        if isinstance(p, JSONResponse):
            return p
        return JSONResponse(gw.list_models(p))

    @app.post("/v1/relay/session-tokens")
    async def session_tokens(request: Request) -> Response:
        p = principal_for(request, "openai")
        if isinstance(p, JSONResponse):
            return p
        body = await read_json(request, "openai")
        if isinstance(body, JSONResponse):
            return body
        # accept camelCase from TS/Go callers too
        for camel, snake in (("tenantId", "tenant_id"), ("taskId", "task_id"), ("sessionId", "session_id"), ("ttlSec", "ttl_s")):
            if camel in body and snake not in body:
                body[snake] = body.pop(camel)
        try:
            out = await gw.mint_session_token(p, body, auth.token_keys[0])
        except GatewayError as e:
            return error_response("openai", e.status, e.code, e.message)
        return JSONResponse(out, status_code=201)

    app.include_router(build_admin_router(gw, lambda request: principal_for(request, "openai")))

    @app.get("/healthz")
    async def healthz() -> Response:
        return JSONResponse({"status": "ok", "version": __version__})

    @app.get("/readyz")
    async def readyz() -> Response:
        if state["draining"]:
            return JSONResponse({"status": "draining"}, status_code=503)
        store_ok = await gw.usage.ping()
        degraded = isinstance(gw.usage, FallbackUsageStore) and not store_ok
        return JSONResponse({"status": "ready", "usage_store": "redis" if isinstance(gw.usage, FallbackUsageStore) and store_ok
                             else ("memory-fallback" if degraded else "memory"),
                             "deployments": len(gw.router.model_list) if hasattr(gw.router, "model_list") else None,
                             "configured_providers": sorted(gw.catalog.configured or [])})

    @app.get("/metrics")
    async def metrics_endpoint() -> Response:
        return PlainTextResponse(metrics.registry.render(), media_type="text/plain; version=0.0.4")

    return app


def _lazy_app() -> FastAPI:
    return create_app()


app = _lazy_app()


def main() -> None:
    import uvicorn

    s = get_settings()
    uvicorn.run("msn_model_gateway.app:app", host=s.model_gateway_host, port=s.model_gateway_port, log_level=s.log_level.lower())


if __name__ == "__main__":
    main()
