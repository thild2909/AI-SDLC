"""Model Gateway request pipeline (docs/04 §6, docs/03 §8 LLM_REQUEST/LLM_RESPONSE):

  principal → tenant policy → budget (tenant period + task) → LLM_REQUEST redaction → route plan (tier → ordered
  deployments, policy filter, posture rule) → breaker-admitted primary → LiteLLM Router (fallbacks re-checked by the
  access check, per-attempt outcomes → breaker) → LLM_RESPONSE scan → metering (tokens, cost, latency, events).
"""
from __future__ import annotations

import dataclasses
import datetime as dt
import json
import os
import time
import uuid
from collections import Counter
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

import structlog

from .auth import Principal
from .breaker import BreakerBoard, classify_status
from .config import GatewayConfig, TenantPolicy
from .credentials import CredentialService, apply_credentials
from .litellm_router import CURRENT_REQUEST, build_router, configured_providers
from .metering import (
    CompositeEventSink,
    EventSink,
    UsageStore,
    Usage,
    check_budget,
    cost_usd,
    crossed,
    envelope,
    is_priced,
    task_key,
    tenant_key,
    tenant_period,
    usd_budgeted,
)
from .metrics import GatewayMetrics
from .overrides import ActiveOverride, effective_config, effective_policy
from .modelstats import InMemoryQualityStore, InMemoryTaskOutcomes, QualityStore, TaskOutcomes
from .promptlog import CaptureInput, PromptLogger
from .persistence import InMemoryOverrideStore, InMemoryUsageLedger, OverrideStore, UsageLedger, UsageRow, UsageStatus
from .ratelimit import RateLimiter
from .redaction import Redactor, RedactionReport, redact_text
from .routing import Candidate, ModelCatalog, RoutePlan, RoutingError, estimate_input_tokens, plan_route
from .tracing import annotate, request_span

log = structlog.get_logger(__name__)
Endpoint = Literal["chat", "messages", "embeddings"]

# Caller-controllable params (allowlist: never api_base/api_key/mock_response/fallbacks/... from a client).
CHAT_PARAMS = frozenset({
    "temperature", "top_p", "n", "stop", "max_tokens", "max_completion_tokens", "presence_penalty", "frequency_penalty",
    "logit_bias", "user", "response_format", "seed", "tools", "tool_choice", "parallel_tool_calls", "logprobs",
    "top_logprobs", "reasoning_effort", "modalities", "prediction", "audio", "functions", "function_call",
})
MESSAGES_PARAMS = frozenset({
    "max_tokens", "system", "stop_sequences", "temperature", "top_p", "top_k", "tools", "tool_choice", "thinking",
    "output_config", "context_management",
})
EMBEDDING_PARAMS = frozenset({"dimensions", "encoding_format", "user"})
TENANT_KEY_TTL_S = 40 * 86400
TASK_KEY_TTL_S = 30 * 86400


class GatewayError(Exception):
    def __init__(self, status: int, code: str, message: str, headers: dict[str, str] | None = None) -> None:
        super().__init__(message)
        self.status, self.code, self.message, self.headers = status, code, message, headers or {}


@dataclass
class Attempt:
    ref: str
    outcome: str
    status: int | None = None
    detail: str = ""

    def as_dict(self) -> dict[str, Any]:
        return {"ref": self.ref, "outcome": self.outcome, "status": self.status, "detail": self.detail}


@dataclass
class RequestCtx:
    gateway: Gateway
    request_id: str
    endpoint: Endpoint
    tenant_id: str
    task_id: str | None
    policy: TenantPolicy
    plan: RoutePlan
    started: float
    current: Candidate | None = None
    served: Candidate | None = None
    last_outcome: str | None = None
    last_error: Exception | None = None
    attempts: list[Attempt] = field(default_factory=list)
    acquired: set[str] = field(default_factory=set)  # provider ids holding a breaker slot without an outcome
    redaction: RedactionReport = field(default_factory=RedactionReport)
    #: usage-ledger attribution (x-msn-agent-role / x-msn-project-id / x-msn-run-id) + override in force
    attribution: dict[str, str] = field(default_factory=dict)
    override_version: int = 0
    est_tokens: int = 0
    recorded: bool = False
    router: Any = None
    #: prompt log (opt-in, promptlog.py): redacted request fields + completion text, set once the call is routed
    log_request: dict[str, Any] | None = None
    log_completion: str | None = None

    @property
    def allowed(self) -> dict[str, Candidate]:
        return {c.id: c for c in self.plan.candidates}


@dataclass
class Runtime:
    """Per-tenant provider runtime: config with stored credentials applied, catalog and LiteLLM Router."""

    cfg: GatewayConfig
    catalog: ModelCatalog
    router: Any
    stamp: tuple[Any, ...] = ()
    stored: frozenset[str] = frozenset()


@dataclass
class Result:
    """Non-streamed body or streamed iterator + response headers."""

    headers: dict[str, str]
    body: dict[str, Any] | None = None
    stream: AsyncIterator[bytes] | None = None


def _now_utc(clock: Callable[[], float]) -> dt.datetime:
    return dt.datetime.fromtimestamp(clock(), tz=dt.UTC)


class Gateway:
    def __init__(self, cfg: GatewayConfig, *, usage: UsageStore, events: EventSink, redactor: Redactor,
                 metrics: GatewayMetrics | None = None, clock: Callable[[], float] = time.time,
                 environ: dict[str, str] | None = None, ledger: UsageLedger | None = None,
                 overrides: OverrideStore | None = None, credentials: CredentialService | None = None,
                 prompt_log: PromptLogger | None = None) -> None:
        self.cfg = cfg
        self.prompt_log = prompt_log
        #: model comparison inputs (admin `/admin/models/*`); app.py swaps in the Postgres twins
        self.quality: QualityStore = InMemoryQualityStore()
        self.task_outcomes: TaskOutcomes = InMemoryTaskOutcomes()
        self.usage = usage
        self.events = events if isinstance(events, CompositeEventSink) else CompositeEventSink([events])
        self.redactor = redactor
        self.metrics = metrics or GatewayMetrics()
        self.clock = clock
        self.catalog = ModelCatalog(cfg, configured_providers(cfg, environ))
        self.breakers = BreakerBoard(cfg.breaker.transient_threshold, cfg.breaker.cooldown_ladder_s)
        self.router = build_router(cfg, self.catalog, self.access_check, environ)
        self.ledger: UsageLedger = ledger or InMemoryUsageLedger()
        self.overrides: OverrideStore = overrides or InMemoryOverrideStore()
        self.ratelimiter = RateLimiter(clock)
        self._tenant_catalogs: dict[tuple[Any, ...], ModelCatalog] = {}
        self.credentials = credentials
        #: test call used by the admin API (`POST /admin/providers/{id}/test`); tests inject a fake
        self.provider_tester: Callable[[Any, str], Awaitable[Any]] = _default_tester
        self._environ = dict(os.environ if environ is None else environ)
        self.base_runtime = Runtime(cfg, self.catalog, self.router)
        self._runtimes: dict[str, Runtime] = {}
        self.metrics.registry.gauge(
            "msn_mgw_breaker_state", "Circuit breaker state per provider (0 closed, 1 half-open, 2 open)",
            lambda: [({"provider": p.id}, self.breakers.get(p.id).state_value) for p in cfg.providers])

    async def runtime(self, tenant: str) -> Runtime:
        """Stored credentials (tenant, encrypted) win over env keys; tenants without stored credentials share the base."""
        if self.credentials is None or not tenant:
            return self.base_runtime
        recs = await self.credentials.records(tenant)
        if not recs:
            return self.base_runtime
        stamp = tuple((r.provider_id, r.version, r.enabled, r.kind, r.api_base, r.region) for r in recs)
        hit = self._runtimes.get(tenant)
        if hit is not None and hit.stamp == stamp:
            return hit
        cfg, env, stored = apply_credentials(self.cfg, recs, self.credentials, self._environ)
        catalog = ModelCatalog(cfg, configured_providers(cfg, env))
        rt = Runtime(cfg, catalog, build_router(cfg, catalog, self.access_check, env), stamp, frozenset(stored))
        self._runtimes[tenant] = rt
        return rt

    # ------------------------------------------------------------------ policy
    def tenant_policy(self, tenant_id: str) -> TenantPolicy | None:
        return self.cfg.tenants.get(tenant_id) or (self.cfg.default_tenant if self.cfg.allow_unknown_tenants else None)

    def _deny(self, tenant: str, reason: str, status: int, code: str, message: str, headers: dict[str, str] | None = None) -> GatewayError:
        self.metrics.denials.inc({"tenant": tenant, "reason": reason})
        return GatewayError(status, code, message, headers)

    def tenant_catalog(self, tenant: str, active: ActiveOverride | None, rt: Runtime | None = None) -> ModelCatalog:
        """Catalog with the tenant's tier ordering (routing override) over its provider runtime."""
        rt = rt or self.base_runtime
        if active is None or not active.override.tiers:
            return rt.catalog
        key = (tenant, active.version, rt.stamp)
        cat = self._tenant_catalogs.get(key)
        if cat is None:
            self._tenant_catalogs = {k: v for k, v in self._tenant_catalogs.items() if k[0] != tenant}
            cat = self._tenant_catalogs[key] = ModelCatalog(effective_config(rt.cfg, active.override), rt.catalog.configured)
        return cat

    async def _prepare(self, principal: Principal, endpoint: Endpoint, body: dict[str, Any],
                       holder: list[RequestCtx] | None = None) -> RequestCtx:
        tenant = principal.tenant_id
        if not tenant:
            raise GatewayError(400, "invalid_request_error", "x-msn-tenant-id is required for service callers")
        policy = self.tenant_policy(tenant)
        if policy is None:
            raise self._deny(tenant, "unknown_tenant", 403, "permission_error", "tenant has no model gateway policy")
        model = body.get("model")
        if not isinstance(model, str) or not model:
            raise GatewayError(400, "invalid_request_error", "model (string) is required")
        active = await self.overrides.active(tenant)
        rt = await self.runtime(tenant)
        policy = effective_policy(policy, active.override if active else None)
        est = estimate_input_tokens(body)
        rl = self.ratelimiter.check(tenant, active.override.rate_limit if active else None, est)
        if not rl.allowed:
            self.metrics.denials.inc({"tenant": tenant, "reason": "rate_limit"})
            raise GatewayError(429, "rate_limit_exceeded", f"tenant {rl.dimension} per minute limit reached ({rl.used}/{rl.limit})",
                               {"retry-after": str(rl.retry_after_s)})
        denial = await check_budget(self.usage, tenant, principal.task_id, policy, _now_utc(self.clock))
        if denial:
            raise self._deny(tenant, "budget", 429, "budget_exceeded",
                             f"{denial.scope} {denial.dimension} budget exhausted ({denial.used:g}/{denial.limit:g})")
        try:
            plan = plan_route(self.tenant_catalog(tenant, active, rt), policy, model,
                              mode="embedding" if endpoint == "embeddings" else "chat", estimated_input_tokens=est,
                              session_models=principal.models if principal.kind == "session" else None,
                              excluded=frozenset(active.override.disabled_deployments) if active else frozenset())
        except RoutingError as e:
            if e.status == 403:
                self.metrics.denials.inc({"tenant": tenant, "reason": "policy"})
            raise GatewayError(e.status, e.code, f"{e.message}: {'; '.join(e.reasons)}" if e.reasons else e.message) from None
        if usd_budgeted(policy, principal.task_id):
            plan = self._priced_only(tenant, plan, self.cfg, "embedding" if endpoint == "embeddings" else "chat")
        ctx = RequestCtx(self, uuid.uuid4().hex, endpoint, tenant, principal.task_id, policy, plan, self.clock(),
                         attribution={k: v for k, v in principal.extra.items() if isinstance(v, str) and v},
                         override_version=active.version if active else 0, est_tokens=est, router=rt.router)
        if holder is not None:
            holder.append(ctx)
        return ctx

    def _priced_only(self, tenant: str, plan: RoutePlan, cfg: GatewayConfig, mode: str) -> RoutePlan:
        """A USD budget can only be enforced on priced models: unpriced candidates are dropped (fail closed)."""
        keep = [c for c in plan.candidates if is_priced(cfg, c, mode)]
        if len(keep) == len(plan.candidates):
            return plan
        if not keep:
            raise self._deny(tenant, "unpriced_model", 403, "permission_error",
                             f"model '{plan.requested}' has no price configured and the tenant has a USD budget; "
                             "add it to the gateway price table")
        dropped = [(c.id, "unpriced under USD budget") for c in plan.candidates if c not in keep]
        return dataclasses.replace(plan, candidates=keep, rejected=[*plan.rejected, *dropped])

    async def _redact(self, ctx: RequestCtx, body: dict[str, Any], fields: tuple[str, ...]) -> dict[str, Any]:
        out, report = await self.redactor.redact_request(body, secrets=ctx.policy.redact_secrets, pii=ctx.policy.redact_pii, fields=fields)
        ctx.redaction = report
        for kind, n in report.findings.items():
            self.metrics.redactions.inc({"tenant": ctx.tenant_id, "phase": "LLM_REQUEST", "kind": kind}, n)
        if report.guard_errors:
            self.metrics.guard_errors.inc({}, report.guard_errors)
        return out

    # ------------------------------------------------------------------ router plugins
    async def access_check(self, *, model: str, request_kwargs: Any, ctx: Any) -> bool:  # noqa: ARG002
        """LiteLLM `fallback_access_check`: posture/policy plan + breaker; never fail over after a client error."""
        rctx = CURRENT_REQUEST.get()
        if rctx is None or rctx.gateway is not self:
            return False
        if rctx.last_outcome == "client_error":
            return False
        cand = rctx.allowed.get(model)
        if cand is None:
            rctx.attempts.append(Attempt(model, "rejected_not_in_plan"))
            return False
        b = self.breakers.get(cand.provider.id)
        if not b.try_acquire(self.clock()):
            rctx.attempts.append(Attempt(model, "skipped_breaker_open", detail=b.last_reason))
            return False
        rctx.acquired.add(cand.provider.id)
        rctx.current = cand
        return True

    def _cand(self, ctx: RequestCtx, dep_id: str | None) -> Candidate | None:
        return ctx.allowed.get(dep_id or "") or ctx.current

    def on_attempt_failure(self, ctx: RequestCtx, dep_id: str | None, exc: Exception) -> None:
        cand = self._cand(ctx, dep_id)
        if cand is None:
            return
        status = getattr(exc, "status_code", None)
        status = status if isinstance(status, int) else None
        outcome = classify_status(status)
        if outcome == "ok":  # an exception without an error status (e.g. malformed response) is transient
            outcome = "transient"
        b = self.breakers.get(cand.provider.id)
        b.on_failure(outcome, self.clock(), f"HTTP {status}" if status else type(exc).__name__)
        ctx.acquired.discard(cand.provider.id)
        ctx.last_outcome, ctx.last_error = outcome, exc
        ctx.attempts.append(Attempt(cand.id, outcome, status, _err_message(exc)[:300]))
        self.metrics.errors.inc({"tenant": ctx.tenant_id, "provider": cand.provider.id, "model": cand.logical or cand.id, "kind": outcome})

    def on_attempt_success(self, ctx: RequestCtx, dep_id: str | None) -> None:
        cand = self._cand(ctx, dep_id)
        if cand is None or ctx.served is not None:
            return
        self.breakers.get(cand.provider.id).on_success()
        ctx.acquired.discard(cand.provider.id)
        ctx.served = cand
        ctx.last_outcome = "ok"
        ctx.attempts.append(Attempt(cand.id, "ok", 200))

    def _release(self, ctx: RequestCtx) -> None:
        for pid in ctx.acquired:
            self.breakers.get(pid).release()
        ctx.acquired.clear()

    # ------------------------------------------------------------------ execution
    def _admit_primary(self, ctx: RequestCtx) -> list[Candidate]:
        cands = ctx.plan.candidates
        for i, c in enumerate(cands):
            b = self.breakers.get(c.provider.id)
            if b.try_acquire(self.clock()):
                ctx.acquired.add(c.provider.id)
                ctx.current = c
                return cands[i:]
            ctx.attempts.append(Attempt(c.id, "skipped_breaker_open", detail=b.last_reason))
        raise self._unavailable(ctx)

    def _unavailable(self, ctx: RequestCtx) -> GatewayError:
        self.metrics.requests.inc({"endpoint": ctx.endpoint, "tenant": ctx.tenant_id, "provider": "none", "model": ctx.plan.requested, "outcome": "unavailable"})
        all_open = all(a.outcome == "skipped_breaker_open" for a in ctx.attempts)
        if all_open:
            soonest = min(self.breakers.get(c.provider.id).open_until for c in ctx.plan.candidates)
            retry_after = max(1, int(soonest - self.clock() + 0.999))
        else:
            retry_after = 5
        summary = ", ".join(f"{a.ref}={a.outcome}" + (f"({a.status})" if a.status else "") for a in ctx.attempts)
        return GatewayError(503, "overloaded_error", f"no provider available: {summary}",
                            {"retry-after": str(retry_after), "x-msn-request-id": ctx.request_id})

    async def _call(self, ctx: RequestCtx, fn: Callable[..., Awaitable[Any]], **kwargs: Any) -> Any:
        chain = self._admit_primary(ctx)
        token = CURRENT_REQUEST.set(ctx)
        try:
            result = await fn(model=chain[0].id, fallbacks=[c.id for c in chain[1:]], **kwargs)
        except Exception as exc:
            self._release(ctx)
            if not ctx.attempts or ctx.last_outcome is None:
                raise
            if ctx.last_outcome == "client_error":
                status = getattr(ctx.last_error, "status_code", 400) or 400
                self.metrics.requests.inc({"endpoint": ctx.endpoint, "tenant": ctx.tenant_id, "provider": (ctx.current.provider.id if ctx.current else "none"),
                                           "model": ctx.plan.requested, "outcome": "client_error"})
                raise GatewayError(int(status), "invalid_request_error", f"upstream rejected the request: {_err_message(ctx.last_error or exc)[:500]}",
                                   {"x-msn-request-id": ctx.request_id}) from None
            raise self._unavailable(ctx) from None
        finally:
            CURRENT_REQUEST.reset(token)
        # A slot still held belongs to the deployment now streaming (its outcome is decided at the first chunk).
        held = {ctx.current.provider.id} if ctx.current is not None and ctx.served is None else set()
        for pid in list(ctx.acquired - held):
            self.breakers.get(pid).release()
            ctx.acquired.discard(pid)
        return result

    def _headers(self, ctx: RequestCtx) -> dict[str, str]:
        served = ctx.served or ctx.current
        h = {"x-msn-request-id": ctx.request_id, "x-msn-route": served.id if served else ""}
        if ctx.redaction.total:
            h["x-msn-redactions"] = str(ctx.redaction.total)
        if served is not None and ctx.plan.candidates and served.id != ctx.plan.candidates[0].id:
            h["x-msn-failover"] = "true"
        return h

    async def meter(self, ctx: RequestCtx, usage: Usage, *, stream: bool, outcome: str = "ok", mode: str = "chat") -> float:
        served = ctx.served or ctx.current
        if served is None:
            return 0.0
        now = self.clock()
        model = served.logical or served.id
        lbl = {"tenant": ctx.tenant_id, "provider": served.provider.id, "model": model}
        for ttype, n in (("input", usage.input_tokens), ("cache_read", usage.cache_read_tokens),
                         ("cache_write", usage.cache_write_tokens), ("output", usage.output_tokens)):
            if n:
                self.metrics.tokens.inc({**lbl, "token_type": ttype}, n)
        usd = cost_usd(self.cfg, served, usage, mode)
        # request span (non-streamed) / HTTP server span (streamed, metered at end of stream): usage numbers only
        annotate({"gen_ai.usage.input_tokens": usage.prompt_total, "gen_ai.usage.output_tokens": usage.output_tokens,
                  "msn.cache_read_tokens": usage.cache_read_tokens, "msn.cost_usd": usd, "msn.provider": served.provider.id,
                  "msn.deployment": served.id, "msn.metered_outcome": outcome})
        self.metrics.cost.inc(lbl, usd)
        self.metrics.latency.observe(now - ctx.started, lbl)
        self.metrics.requests.inc({"endpoint": ctx.endpoint, **lbl, "outcome": outcome})
        primary = ctx.plan.candidates[0]
        if served.id != primary.id:
            self.metrics.failovers.inc({"from": primary.provider.id, "to": served.provider.id})

        wall = _now_utc(self.clock)
        period = tenant_period(ctx.policy, wall)
        scopes: list[tuple[str, str, Any, int]] = [("tenant", tenant_key(ctx.tenant_id, period), ctx.policy.budget, TENANT_KEY_TTL_S)]
        if ctx.task_id:
            scopes.append(("task", task_key(ctx.tenant_id, ctx.task_id), ctx.policy.task_budget, TASK_KEY_TTL_S))
        thresholds: list[dict[str, Any]] = []
        for scope, key, budget, ttl in scopes:
            try:
                before = await self.usage.get(key)
                after = await self.usage.add(key, usd, usage.total, ttl)
            except Exception as exc:  # noqa: BLE001
                log.error("usage store update failed", error=str(exc)[:200])
                continue
            for dim, pct, limit in crossed(budget, before, after):
                thresholds.append({"scope": scope, "dimension": dim, "pct": pct, "limit": limit, "used": getattr(after, dim),
                                   "period": period if scope == "tenant" else None})
        if self.cfg.emit_usage_events:
            await self.events.emit(envelope("llm.usage_recorded", ctx.tenant_id, {
                "request_id": ctx.request_id, "endpoint": ctx.endpoint, "requested_model": ctx.plan.requested,
                "provider": served.provider.id, "model": served.deployment.model, "logical_model": served.logical,
                "stream": stream, "outcome": outcome, "input_tokens": usage.input_tokens,
                "cache_read_tokens": usage.cache_read_tokens, "cache_write_tokens": usage.cache_write_tokens,
                "output_tokens": usage.output_tokens,
                "cache_hit_ratio": round(usage.cache_read_tokens / usage.prompt_total, 3) if usage.prompt_total else 0.0,
                "usd": usd, "latency_ms": int((now - ctx.started) * 1000), "failover": served.id != primary.id,
                "attempts": [a.as_dict() for a in ctx.attempts], "redactions": dict(ctx.redaction.findings),
                "budget_period": period,
            }, task_id=ctx.task_id, correlation_id=ctx.request_id, now=wall))
        for t in thresholds:
            await self.events.emit(envelope("budget.threshold_reached", ctx.tenant_id, t, task_id=ctx.task_id,
                                            correlation_id=ctx.request_id, now=wall))
        self.ratelimiter.settle(ctx.tenant_id, ctx.est_tokens, usage.total)
        await self._ledger(ctx, "ok" if outcome == "ok" else "error", None if outcome == "ok" else outcome, usage=usage,
                           usd=usd, stream=stream, served=served)
        return usd

    # ------------------------------------------------------------------ usage ledger
    def _tier_of(self, requested: str) -> str | None:
        name = self.catalog.resolve_name(requested)
        return name if name in self.cfg.tiers else None

    async def _ledger(self, ctx: RequestCtx | None, status: UsageStatus, error_class: str | None, *,
                      principal: Principal | None = None, endpoint: str | None = None, requested: str | None = None,
                      usage: Usage | None = None, usd: float = 0.0, stream: bool = False,
                      served: Candidate | None = None) -> None:
        if ctx is not None:
            if ctx.recorded:
                return
            ctx.recorded = True
        tenant = ctx.tenant_id if ctx else (principal.tenant_id if principal else None)
        if not tenant:
            return
        attrib = ctx.attribution if ctx else {k: v for k, v in (principal.extra if principal else {}).items() if isinstance(v, str) and v}
        cand = served or (ctx.served or ctx.current if ctx else None)
        req = ctx.plan.requested if ctx else (requested or "")
        u = usage or Usage()
        now = self.clock()
        row = UsageRow(
            usage_id=uuid.uuid4().hex, tenant_id=tenant, request_id=ctx.request_id if ctx else uuid.uuid4().hex,
            endpoint=(ctx.endpoint if ctx else endpoint) or "chat", requested_model=req[:200], status=status,
            created_at=_now_utc(self.clock).isoformat().replace("+00:00", "Z"),
            project_id=attrib.get("project_id"), task_id=(ctx.task_id if ctx else principal.task_id if principal else None),
            run_id=attrib.get("run_id"), agent_role=attrib.get("agent_role"), tier=self._tier_of(req) if req else None,
            logical_model=cand.logical if cand else None, provider=cand.provider.id if cand else None,
            deployment=cand.id if cand else None, tokens_in=u.input_tokens, tokens_out=u.output_tokens,
            cache_read_tokens=u.cache_read_tokens, cache_write_tokens=u.cache_write_tokens, cost_usd=round(usd, 8),
            latency_ms=int(max(0.0, now - ctx.started) * 1000) if ctx else 0, error_class=error_class,
            cache_hit=u.cache_read_tokens > 0,
            failover=bool(ctx and cand and ctx.plan.candidates and cand.id != ctx.plan.candidates[0].id), stream=stream)
        try:
            await self.ledger.record(row)
        except Exception as e:  # noqa: BLE001 - never fail a call because of the ledger
            log.error("usage ledger record failed", error=str(e)[:200])
        if ctx is not None and ctx.log_request is not None and self.prompt_log is not None:
            await self.prompt_log.capture(CaptureInput(
                tenant_id=tenant, policy=ctx.policy, request_id=row.request_id, endpoint=row.endpoint,
                requested_model=row.requested_model, status=status, request=ctx.log_request, completion=ctx.log_completion,
                deployment=row.deployment, attribution={**attrib, **({"task_id": ctx.task_id} if ctx.task_id else {})},
                stream=stream, request_redactions=ctx.redaction.total))

    async def _record_failure(self, endpoint: Endpoint, principal: Principal, body: dict[str, Any],
                              ctx: RequestCtx | None, e: GatewayError) -> None:
        if e.status == 429 and e.code == "rate_limit_exceeded":
            status, cls = "rate_limited", "rate_limit"
        elif e.status == 429:
            status, cls = "budget_exceeded", "budget"
        elif e.status == 403:
            status, cls = "denied", "policy"
        elif e.status == 401:
            status, cls = "denied", "auth"
        elif e.status == 503:
            status, cls = "unavailable", (ctx.last_outcome if ctx and ctx.last_outcome not in (None, "ok") else "unavailable")
        elif 400 <= e.status < 500:
            status, cls = "error", "client_error"
        else:
            status, cls = "error", (ctx.last_outcome if ctx and ctx.last_outcome not in (None, "ok") else "internal")
        model = body.get("model")
        await self._ledger(ctx, status, cls, principal=principal, endpoint=endpoint,  # type: ignore[arg-type]
                           requested=model if isinstance(model, str) else "")

    async def _ledgered(self, endpoint: Endpoint, principal: Principal, body: dict[str, Any],
                        fn: Callable[[list[RequestCtx]], Awaitable[Result]]) -> Result:
        holder: list[RequestCtx] = []
        requested = body.get("model")
        async with request_span(endpoint, principal.tenant_id or "", requested if isinstance(requested, str) else "") as span:
            try:
                res = await fn(holder)
            except GatewayError as e:
                await self._record_failure(endpoint, principal, body, holder[0] if holder else None, e)
                raise
            finally:
                if span is not None and holder:
                    self._trace_route(span, holder[0])
            if span is not None:
                annotate({"msn.outcome": "ok", "msn.stream": res.stream is not None}, span)
            return res

    def _trace_route(self, span: Any, ctx: RequestCtx) -> None:
        """Route facts on the request span: ids, counts and flags only — never message content."""
        served = ctx.served or ctx.current
        primary = ctx.plan.candidates[0] if ctx.plan.candidates else None
        annotate({"msn.tenant_id": ctx.tenant_id, "msn.task_id": ctx.task_id, "msn.request_id": ctx.request_id,
                  "msn.model_tier": self._tier_of(ctx.plan.requested), "msn.provider": served.provider.id if served else None,
                  "msn.deployment": served.id if served else None, "gen_ai.response.model": served.deployment.model if served else None,
                  "msn.attempts": len(ctx.attempts), "msn.failover": bool(served and primary and served.id != primary.id),
                  "msn.redactions": ctx.redaction.total, "msn.candidates": len(ctx.plan.candidates),
                  "msn.agent_role": ctx.attribution.get("agent_role")}, span)

    def _response_scan(self, ctx: RequestCtx, texts: list[str]) -> list[str]:
        """LLM_RESPONSE: count (and if the tenant asks, redact) secrets/PII in model output."""
        out = []
        total: Counter[str] = Counter()
        for t in texts:
            red, f = redact_text(t, secrets=True, pii=ctx.policy.redact_pii)
            total.update(f)
            out.append(red if ctx.policy.redact_response else t)
        for kind, n in total.items():
            self.metrics.redactions.inc({"tenant": ctx.tenant_id, "phase": "LLM_RESPONSE", "kind": kind}, n)
        return out

    def _reject_stream_if_redacting(self, ctx: RequestCtx, stream: bool) -> None:
        """Streamed output cannot be redacted reliably (a secret may span chunks and is already sent when detected),
        so a tenant with `redact_response` must use non-streamed calls. Rejected before any upstream call."""
        if stream and ctx.policy.redact_response:
            raise self._deny(ctx.tenant_id, "redact_response_stream", 400, "invalid_request_error",
                             "stream=true is not allowed for this tenant: response redaction (redact_response) "
                             "requires a non-streamed request")

    # ------------------------------------------------------------------ endpoints
    async def chat_completions(self, principal: Principal, body: dict[str, Any]) -> Result:
        return await self._ledgered("chat", principal, body, lambda h: self._chat_completions(principal, body, h))

    async def _chat_completions(self, principal: Principal, body: dict[str, Any], holder: list[RequestCtx]) -> Result:
        if not isinstance(body.get("messages"), list):
            raise GatewayError(400, "invalid_request_error", "messages (array) is required")
        ctx = await self._prepare(principal, "chat", body, holder)
        body = await self._redact(ctx, body, ("messages",))
        stream = body.get("stream") is True
        self._reject_stream_if_redacting(ctx, stream)
        ctx.log_request = {"messages": body["messages"]}
        client_wants_usage = bool((body.get("stream_options") or {}).get("include_usage"))
        params = {k: v for k, v in body.items() if k in CHAT_PARAMS}
        if stream:
            params["stream"] = True
            params["stream_options"] = {"include_usage": True}
        resp = await self._call(ctx, ctx.router.acompletion, messages=body["messages"], **params)
        if not stream:
            out = resp.model_dump(exclude_none=True)
            out = {k: v for k, v in out.items() if not k.startswith("_")}
            msgs = [c.get("message", {}) for c in out.get("choices", [])]
            texts = self._response_scan(ctx, [m.get("content") or "" for m in msgs])
            if ctx.policy.redact_response:
                for m, t in zip(msgs, texts, strict=True):
                    if m.get("content"):
                        m["content"] = t
            ctx.log_completion = "\n".join(t for t in texts if t)
            await self.meter(ctx, Usage.from_openai(resp.usage), stream=False)
            return Result(self._headers(ctx), body=out)
        texts: list[str] = []
        return await self._stream_result(ctx, resp, self._chat_frames(ctx, client_wants_usage, texts), texts)

    async def messages(self, principal: Principal, body: dict[str, Any], anthropic_beta: str | None = None) -> Result:
        return await self._ledgered("messages", principal, body,
                                    lambda h: self._messages(principal, body, anthropic_beta, h))

    async def _messages(self, principal: Principal, body: dict[str, Any], anthropic_beta: str | None,
                        holder: list[RequestCtx]) -> Result:
        if not isinstance(body.get("messages"), list):
            raise GatewayError(400, "invalid_request_error", "messages (array) is required")
        if not isinstance(body.get("max_tokens"), int):
            raise GatewayError(400, "invalid_request_error", "max_tokens (integer) is required")
        ctx = await self._prepare(principal, "messages", body, holder)
        body = await self._redact(ctx, body, ("messages", "system"))
        stream = body.get("stream") is True
        self._reject_stream_if_redacting(ctx, stream)
        ctx.log_request = {"messages": body["messages"], "system": body.get("system")}
        params = {k: v for k, v in body.items() if k in MESSAGES_PARAMS}
        md = body.get("metadata")
        if isinstance(md, dict) and isinstance(md.get("user_id"), str):
            params["metadata"] = {"user_id": md["user_id"]}
        if anthropic_beta:
            params["extra_headers"] = {"anthropic-beta": anthropic_beta}
        resp = await self._call(ctx, ctx.router.aanthropic_messages, messages=body["messages"], stream=stream, **params)
        if not stream:
            out = dict(resp) if isinstance(resp, dict) else resp.model_dump(exclude_none=True)
            out = {k: v for k, v in out.items() if not k.startswith("_")}
            blocks = [b for b in out.get("content") or [] if isinstance(b, dict) and b.get("type") == "text"]
            texts = self._response_scan(ctx, [b.get("text") or "" for b in blocks])
            if ctx.policy.redact_response:
                for b, t in zip(blocks, texts, strict=True):
                    b["text"] = t
            ctx.log_completion = "\n".join(t for t in texts if t)
            await self.meter(ctx, Usage.from_anthropic(out.get("usage")), stream=False)
            return Result(self._headers(ctx), body=out)
        texts: list[str] = []
        return await self._stream_result(ctx, resp, self._anthropic_frames(ctx, texts), texts)

    async def embeddings(self, principal: Principal, body: dict[str, Any]) -> Result:
        return await self._ledgered("embeddings", principal, body, lambda h: self._embeddings(principal, body, h))

    async def _embeddings(self, principal: Principal, body: dict[str, Any], holder: list[RequestCtx]) -> Result:
        inp = body.get("input")
        if not (isinstance(inp, str) or (isinstance(inp, list) and inp)):
            raise GatewayError(400, "invalid_request_error", "input (string or array) is required")
        ctx = await self._prepare(principal, "embeddings", body, holder)
        if isinstance(inp, str) or all(isinstance(x, str) for x in inp):
            texts = [inp] if isinstance(inp, str) else list(inp)
            red, report = await self.redactor.redact_texts(texts, secrets=ctx.policy.redact_secrets, pii=ctx.policy.redact_pii)
            ctx.redaction = report
            for kind, n in report.findings.items():
                self.metrics.redactions.inc({"tenant": ctx.tenant_id, "phase": "LLM_REQUEST", "kind": kind}, n)
            inp = red[0] if isinstance(body["input"], str) else red
        params = {k: v for k, v in body.items() if k in EMBEDDING_PARAMS}
        resp = await self._call(ctx, ctx.router.aembedding, input=inp, **params)
        if ctx.served is None and ctx.current is not None:
            self.on_attempt_success(ctx, ctx.current.id)
        out = resp.model_dump(exclude_none=True) if hasattr(resp, "model_dump") else dict(resp)
        out = {k: v for k, v in out.items() if not k.startswith("_")}
        u = out.get("usage") or {}
        await self.meter(ctx, Usage(input_tokens=int(u.get("prompt_tokens") or u.get("total_tokens") or 0)), stream=False, mode="embedding")
        return Result(self._headers(ctx), body=out)

    # ------------------------------------------------------------------ streaming
    async def _stream_result(self, ctx: RequestCtx, stream: Any, framer: Callable[[Any], AsyncIterator[tuple[bytes, Usage | None]]],
                             texts: list[str] | None = None) -> Result:
        """Pre-fetch the first chunk (so failover before first byte is complete and headers name the served route),
        then stream the rest; breaker success is recorded at the first chunk, metering at the end. `texts` collects the
        streamed output text (filled by the framer); its secrets/PII are counted (LLM_RESPONSE) once the stream ends."""
        token = CURRENT_REQUEST.set(ctx)
        frames = framer(stream)
        try:
            first = await frames.__anext__()
        except StopAsyncIteration:
            first = None
        except Exception as exc:
            self._stream_failed(ctx, exc)
            self._release(ctx)
            raise self._unavailable(ctx) from None
        finally:
            CURRENT_REQUEST.reset(token)
        if ctx.served is None and ctx.current is not None:
            self.on_attempt_success(ctx, ctx.current.id)
        served = ctx.served
        self.metrics.ttft.observe(self.clock() - ctx.started, {"provider": served.provider.id if served else "none", "model": (served.logical or served.id) if served else ""})
        headers = self._headers(ctx)

        async def body() -> AsyncIterator[bytes]:
            CURRENT_REQUEST.set(ctx)
            usage = Usage()
            outcome = "ok"
            try:
                if first is not None:
                    data, u = first
                    usage = _merge_usage(usage, u)
                    if data:
                        yield data
                    async for data, u in frames:
                        usage = _merge_usage(usage, u)
                        if data:
                            yield data
            except Exception as exc:  # noqa: BLE001 – mid-stream upstream failure
                outcome = "stream_error"
                self._stream_failed(ctx, exc)
                yield _sse_error(ctx.endpoint, "upstream stream interrupted")
            finally:
                self._release(ctx)
                if texts:  # count only: redact_response tenants never reach a stream (_reject_stream_if_redacting)
                    self._response_scan(ctx, ["".join(texts)])
                ctx.log_completion = "".join(texts) if texts is not None else None
                await self.meter(ctx, usage, stream=True, outcome=outcome)

        return Result(headers, stream=body())

    def _stream_failed(self, ctx: RequestCtx, exc: Exception) -> None:
        cand = ctx.current
        if cand is None:
            return
        self.breakers.get(cand.provider.id).on_failure("transient", self.clock(), "stream interrupted")
        ctx.attempts.append(Attempt(cand.id, "stream_error", detail=_err_message(exc)[:200]))
        self.metrics.errors.inc({"tenant": ctx.tenant_id, "provider": cand.provider.id, "model": cand.logical or cand.id, "kind": "stream_error"})
        log.warning("stream ended abnormally", request_id=ctx.request_id, error=_err_message(exc)[:200])

    def _chat_frames(self, ctx: RequestCtx, client_wants_usage: bool,  # noqa: ARG002
                     texts: list[str] | None = None) -> Callable[[Any], AsyncIterator[tuple[bytes, Usage | None]]]:
        async def frames(stream: Any) -> AsyncIterator[tuple[bytes, Usage | None]]:
            async for chunk in stream:
                d = chunk.model_dump(exclude_none=True) if hasattr(chunk, "model_dump") else dict(chunk)
                d = {k: v for k, v in d.items() if not k.startswith("_")}
                if texts is not None:
                    for c in d.get("choices") or []:
                        content = (c.get("delta") or {}).get("content") if isinstance(c, dict) else None
                        if isinstance(content, str) and content:
                            texts.append(content)
                u = Usage.from_openai(d.get("usage")) if d.get("usage") else None
                if u is not None and not d.get("choices") and not client_wants_usage:
                    yield b"", u
                    continue
                if not client_wants_usage:
                    d.pop("usage", None)
                yield f"data: {json.dumps(d, separators=(',', ':'))}\n\n".encode(), u
            yield b"data: [DONE]\n\n", None
        return frames

    def _anthropic_frames(self, ctx: RequestCtx,  # noqa: ARG002
                          texts: list[str] | None = None) -> Callable[[Any], AsyncIterator[tuple[bytes, Usage | None]]]:
        async def frames(stream: Any) -> AsyncIterator[tuple[bytes, Usage | None]]:
            tap = AnthropicUsageTap(texts)
            if isinstance(stream, dict):  # provider/mock answered non-streamed: replay it as an Anthropic SSE sequence
                for data in _message_as_sse(stream):
                    yield data, tap.feed(data)
                return
            async for chunk in stream:
                data = chunk if isinstance(chunk, bytes) else (chunk.encode() if isinstance(chunk, str) else
                                                               f"event: {chunk.get('type')}\ndata: {json.dumps(chunk)}\n\n".encode())
                yield data, tap.feed(data)
        return frames

    async def mint_session_token(self, principal: Principal, req: dict[str, Any], key: bytes) -> dict[str, Any]:
        from .auth import MAX_TOKEN_TTL_S, MIN_TOKEN_TTL_S, mint_session_token

        if principal.kind != "service":
            raise GatewayError(403, "permission_error", "only platform services may mint session tokens")
        tenant, task, session = req.get("tenant_id"), req.get("task_id"), req.get("session_id")
        if not all(isinstance(x, str) and x for x in (tenant, task, session)):
            raise GatewayError(400, "invalid_request_error", "tenant_id, task_id and session_id are required")
        if principal.tenant_id and principal.tenant_id != tenant:
            raise GatewayError(403, "permission_error", "x-msn-tenant-id does not match tenant_id")
        if self.tenant_policy(tenant) is None:  # type: ignore[arg-type]
            raise GatewayError(403, "permission_error", "tenant has no model gateway policy")
        models = req.get("models")
        if models is not None and (not isinstance(models, list) or not all(isinstance(m, str) for m in models)):
            raise GatewayError(400, "invalid_request_error", "models must be a string array")
        ttl_raw = req.get("ttl_s", self.cfg.session_token_default_ttl_s)
        if not isinstance(ttl_raw, int | float):
            raise GatewayError(400, "invalid_request_error", "ttl_s must be a number")
        ttl = int(min(MAX_TOKEN_TTL_S, max(MIN_TOKEN_TTL_S, ttl_raw)))
        try:
            token, exp = mint_session_token(key, tenant_id=tenant, task_id=task, session_id=session, ttl_s=ttl,  # type: ignore[arg-type]
                                            now_s=int(self.clock()), models=models)
        except ValueError as e:
            raise GatewayError(400, "invalid_request_error", str(e)) from None
        return {"token": token, "token_type": "Bearer", "expires_at": dt.datetime.fromtimestamp(exp, tz=dt.UTC).isoformat().replace("+00:00", "Z"),
                "expires_in": ttl, "tenant_id": tenant, "task_id": task, "session_id": session, "models": models}

    def list_models(self, principal: Principal) -> dict[str, Any]:
        policy = self.tenant_policy(principal.tenant_id) if principal.tenant_id else None
        created = int(self.clock())
        data: list[dict[str, Any]] = []
        names: list[tuple[str, str]] = [(t, "tier") for t in self.cfg.tiers] + [(m, "model") for m in self.cfg.models] + \
            [(c.id, "deployment") for c in self.catalog.all_candidates()]
        for name, kind in names:
            mode = "embedding" if (kind == "model" and self.cfg.models[name].mode == "embedding") or \
                (kind == "tier" and all(self.catalog.mode_of(c) == "embedding" for c in self.catalog.resolve(name))) else "chat"
            if policy is not None or principal.kind == "session":
                try:
                    plan_route(self.catalog, policy or self.cfg.default_tenant, name, mode=mode, estimated_input_tokens=0,  # type: ignore[arg-type]
                               session_models=principal.models if principal.kind == "session" else None)
                except RoutingError:
                    continue
            data.append({"id": name, "object": "model", "created": created, "owned_by": "msn", "msn_kind": kind, "msn_mode": mode})
        return {"object": "list", "data": data}


# ---------------------------------------------------------------- helpers
async def _default_tester(router: Any, deployment_id: str) -> Any:
    """One-token completion through LiteLLM on exactly this deployment (no fallbacks)."""
    return await router.acompletion(model=deployment_id, messages=[{"role": "user", "content": "ping"}], max_tokens=1,
                                    fallbacks=[])


def _merge_usage(acc: Usage, u: Usage | None) -> Usage:
    if u is None:
        return acc
    return Usage(max(acc.input_tokens, u.input_tokens), max(acc.cache_read_tokens, u.cache_read_tokens),
                 max(acc.cache_write_tokens, u.cache_write_tokens), max(acc.output_tokens, u.output_tokens))


def _err_message(exc: BaseException) -> str:
    msg = getattr(exc, "message", None) or str(exc)
    return str(msg).replace("\n", " ")


def _message_as_sse(m: dict[str, Any]) -> list[bytes]:
    def ev(name: str, data: dict[str, Any]) -> bytes:
        return f"event: {name}\ndata: {json.dumps({'type': name, **data}, separators=(',', ':'))}\n\n".encode()

    usage = dict(m.get("usage") or {})
    start = {k: v for k, v in m.items() if not k.startswith("_") and k not in ("content", "stop_reason", "stop_sequence")}
    out = [ev("message_start", {"message": {**start, "content": [], "stop_reason": None, "stop_sequence": None,
                                            "usage": {**usage, "output_tokens": 0}}})]
    for i, block in enumerate(m.get("content") or []):
        if block.get("type") == "text":
            out += [ev("content_block_start", {"index": i, "content_block": {"type": "text", "text": ""}}),
                    ev("content_block_delta", {"index": i, "delta": {"type": "text_delta", "text": block.get("text", "")}})]
        elif block.get("type") == "tool_use":
            out += [ev("content_block_start", {"index": i, "content_block": {**block, "input": {}}}),
                    ev("content_block_delta", {"index": i, "delta": {"type": "input_json_delta", "partial_json": json.dumps(block.get("input") or {})}})]
        else:
            out.append(ev("content_block_start", {"index": i, "content_block": block}))
        out.append(ev("content_block_stop", {"index": i}))
    out += [ev("message_delta", {"delta": {"stop_reason": m.get("stop_reason"), "stop_sequence": m.get("stop_sequence")},
                                 "usage": {"output_tokens": usage.get("output_tokens", 0)}}),
            ev("message_stop", {})]
    return out


def _sse_error(endpoint: str, message: str) -> bytes:
    if endpoint == "messages":
        return f"event: error\ndata: {json.dumps({'type': 'error', 'error': {'type': 'api_error', 'message': message}})}\n\n".encode()
    return f"data: {json.dumps({'error': {'message': message, 'type': 'upstream_error', 'code': 502}})}\n\n".encode()


class AnthropicUsageTap:
    """Incremental SSE parser over Anthropic event-stream bytes; extracts usage from message_start / message_delta."""

    def __init__(self, texts: list[str] | None = None) -> None:
        self._buf = ""
        self.usage = Usage()
        #: When given, `text_delta` fragments are appended (response secret/PII counting).
        self.texts = texts

    def feed(self, data: bytes) -> Usage | None:
        self._buf += data.decode("utf-8", errors="replace").replace("\r\n", "\n")
        changed = False
        while "\n\n" in self._buf:
            block, self._buf = self._buf.split("\n\n", 1)
            payload = "\n".join(line[5:].lstrip() for line in block.split("\n") if line.startswith("data:"))
            if not payload:
                continue
            try:
                ev = json.loads(payload)
            except ValueError:
                continue
            if ev.get("type") == "message_start":
                u = Usage.from_anthropic((ev.get("message") or {}).get("usage"))
                self.usage = _merge_usage(self.usage, u)
                changed = True
            elif ev.get("type") == "message_delta" and ev.get("usage"):
                self.usage = _merge_usage(self.usage, Usage.from_anthropic(ev["usage"]))
                changed = True
            elif ev.get("type") == "content_block_delta" and self.texts is not None:
                delta = ev.get("delta") or {}
                if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                    self.texts.append(delta["text"])
        return self.usage if changed else None
