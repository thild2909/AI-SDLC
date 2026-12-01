"""Usage metering, cost attribution and budgets (docs/04 §6 "budget", §8 FinOps; docs/09 §9 KPI 6 cost/verified task).

Counters are kept per (tenant, period) and per (tenant, task) in Redis (shared across replicas) with an in-memory
fallback. Budget thresholds 50/80/100 % emit `budget.threshold_reached` events; at ≥100 % new requests are denied.
Every call emits `llm.usage_recorded` (tokens, cache hits, cost, latency, route, attempts) for FinOps.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import json
import uuid
from dataclasses import dataclass
from typing import Any, Literal, Protocol

import structlog

from .config import Budget, GatewayConfig, Price, TenantPolicy
from .routing import Candidate

log = structlog.get_logger(__name__)
THRESHOLDS = (0.5, 0.8, 1.0)


@dataclass
class Usage:
    input_tokens: int = 0  # uncached prompt tokens
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    output_tokens: int = 0

    @property
    def total(self) -> int:
        return self.input_tokens + self.cache_read_tokens + self.cache_write_tokens + self.output_tokens

    @property
    def prompt_total(self) -> int:
        return self.input_tokens + self.cache_read_tokens + self.cache_write_tokens

    @classmethod
    def from_openai(cls, u: Any) -> Usage:
        if u is None:
            return cls()
        g = (lambda o, k: (o.get(k) if isinstance(o, dict) else getattr(o, k, None)) or 0)
        details = (u.get("prompt_tokens_details") if isinstance(u, dict) else getattr(u, "prompt_tokens_details", None)) or {}
        cached = g(details, "cached_tokens") or g(u, "cache_read_input_tokens")
        written = g(u, "cache_creation_input_tokens") or g(details, "cache_creation_tokens") or g(details, "cache_write_tokens")
        prompt = g(u, "prompt_tokens")
        return cls(max(0, prompt - cached - written), cached, written, g(u, "completion_tokens"))

    @classmethod
    def from_anthropic(cls, u: dict[str, Any] | None) -> Usage:
        u = u or {}
        return cls(int(u.get("input_tokens") or 0), int(u.get("cache_read_input_tokens") or 0),
                   int(u.get("cache_creation_input_tokens") or 0), int(u.get("output_tokens") or 0))


def price_for(cfg: GatewayConfig, c: Candidate) -> Price | None:
    return cfg.prices.get(c.id) or (cfg.prices.get(c.logical) if c.logical else None)


def litellm_model_string(c: Candidate, mode: str = "chat") -> str:
    kind = c.provider.kind
    if kind == "ollama":
        return f"{'ollama_chat' if mode == 'chat' else 'ollama'}/{c.deployment.model}"
    return f"{kind}/{c.deployment.model}"


def cost_usd(cfg: GatewayConfig, c: Candidate, u: Usage, mode: str = "chat") -> float:
    """Config price table first (authoritative, covers models newer than LiteLLM's map), else LiteLLM cost tracking."""
    p = price_for(cfg, c)
    if p is not None:
        cached = p.cached_input_per_1m if p.cached_input_per_1m is not None else p.input_per_1m * 0.1
        write = p.cache_write_per_1m if p.cache_write_per_1m is not None else p.input_per_1m * 1.25
        usd = (u.input_tokens * p.input_per_1m + u.cache_read_tokens * cached + u.cache_write_tokens * write
               + u.output_tokens * p.output_per_1m) / 1_000_000
        return round(usd, 8)
    if not _litellm_priced(c, mode):
        _warn_unpriced(c, mode)
        return 0.0
    try:
        import litellm

        prompt_cost, completion_cost = litellm.cost_per_token(
            model=litellm_model_string(c, mode), prompt_tokens=u.prompt_total, completion_tokens=u.output_tokens,
            cache_read_input_tokens=u.cache_read_tokens, cache_creation_input_tokens=u.cache_write_tokens,
        )
        return round(float(prompt_cost) + float(completion_cost), 8)
    except Exception:  # noqa: BLE001 – unknown model in LiteLLM's map → unpriced (still metered in tokens)
        _warn_unpriced(c, mode)
        return 0.0


def _litellm_priced(c: Candidate, mode: str) -> bool:
    """LiteLLM knows a non-zero cost for the model. A zero/absent cost does not count: LiteLLM's Router registers every
    deployment it serves with zero costs, so `cost_per_token` silently answers 0.0 for models it cannot price.
    Free models (local) therefore need an explicit `Price(input_per_1m=0, ...)` in the config price table."""
    try:
        import litellm

        info = litellm.get_model_info(litellm_model_string(c, mode))
    except Exception:  # noqa: BLE001 – not in LiteLLM's map
        return False
    return bool(info.get("input_cost_per_token") or info.get("output_cost_per_token"))


#: (model, metric) pairs already warned about as unpriced — log once per process, not per request.
_UNPRICED_WARNED: set[tuple[str, str]] = set()


def _warn_unpriced(c: Candidate, mode: str) -> None:
    key = (c.logical or c.id, mode)
    if key not in _UNPRICED_WARNED:
        _UNPRICED_WARNED.add(key)
        log.warning("model has no price (config table or LiteLLM map); cost metered as 0 USD", model=key[0],
                    deployment=c.id, metric=mode)


def is_priced(cfg: GatewayConfig, c: Candidate, mode: str = "chat") -> bool:
    """True when `cost_usd` attributes a real cost: a config price (may be 0 for free models) or a LiteLLM map price."""
    if price_for(cfg, c) is not None or _litellm_priced(c, mode):
        return True
    _warn_unpriced(c, mode)
    return False


def usd_budgeted(policy: TenantPolicy, task: str | None) -> bool:
    """A USD limit applies to this request (tenant budget, or the task budget when the request carries a task)."""
    return bool((policy.budget and policy.budget.usd) or (task and policy.task_budget and policy.task_budget.usd))


# ---------------------------------------------------------------- usage store
@dataclass
class Totals:
    usd: float = 0.0
    tokens: int = 0


class UsageStore(Protocol):
    async def get(self, key: str) -> Totals: ...
    async def add(self, key: str, usd: float, tokens: int, ttl_s: int | None) -> Totals: ...
    async def ping(self) -> bool: ...


class InMemoryUsageStore:
    def __init__(self) -> None:
        self._m: dict[str, Totals] = {}
        self._lock = asyncio.Lock()

    async def get(self, key: str) -> Totals:
        t = self._m.get(key, Totals())
        return Totals(t.usd, t.tokens)

    async def add(self, key: str, usd: float, tokens: int, ttl_s: int | None) -> Totals:
        async with self._lock:
            cur = self._m.get(key, Totals())
            nxt = Totals(cur.usd + usd, cur.tokens + tokens)
            self._m[key] = nxt
            return Totals(nxt.usd, nxt.tokens)

    async def ping(self) -> bool:
        return True


class RedisUsageStore:
    PREFIX = "msn:mgw:usage:"

    def __init__(self, url: str) -> None:
        import redis.asyncio as aioredis

        self._r = aioredis.from_url(url, socket_timeout=2.0, socket_connect_timeout=1.0)

    async def get(self, key: str) -> Totals:
        h = await self._r.hgetall(self.PREFIX + key)
        return Totals(float(h.get(b"usd", 0) or 0), int(float(h.get(b"tokens", 0) or 0)))

    async def add(self, key: str, usd: float, tokens: int, ttl_s: int | None) -> Totals:
        k = self.PREFIX + key
        pipe = self._r.pipeline(transaction=True)
        pipe.hincrbyfloat(k, "usd", usd)
        pipe.hincrby(k, "tokens", tokens)
        if ttl_s:
            pipe.expire(k, ttl_s)
        res = await pipe.execute()
        return Totals(float(res[0]), int(res[1]))

    async def ping(self) -> bool:
        return bool(await self._r.ping())

    async def close(self) -> None:
        await self._r.aclose()


class FallbackUsageStore:
    """Redis when reachable; on error log + serve from memory (budgets degrade to per-replica, never to 'unlimited')."""

    def __init__(self, primary: UsageStore, fallback: UsageStore | None = None) -> None:
        self.primary, self.fallback = primary, fallback or InMemoryUsageStore()
        self.degraded = False

    async def _do(self, name: str, *args: Any) -> Any:
        try:
            r = await getattr(self.primary, name)(*args)
            self.degraded = False
            return r
        except Exception as exc:  # noqa: BLE001
            if not self.degraded:
                log.warning("usage store unavailable; using in-memory fallback", error=str(exc)[:200])
            self.degraded = True
            return await getattr(self.fallback, name)(*args)

    async def get(self, key: str) -> Totals:
        return await self._do("get", key)

    async def add(self, key: str, usd: float, tokens: int, ttl_s: int | None) -> Totals:
        return await self._do("add", key, usd, tokens, ttl_s)

    async def ping(self) -> bool:
        try:
            return bool(await self.primary.ping())
        except Exception:  # noqa: BLE001
            return False


def tenant_period(policy: TenantPolicy, now: dt.datetime) -> str:
    return now.strftime("%Y-%m-%d") if policy.budget_period == "day" else now.strftime("%Y-%m")


def tenant_key(tenant: str, period: str) -> str:
    return f"tenant:{tenant}:{period}"


def task_key(tenant: str, task: str) -> str:
    return f"task:{tenant}:{task}"


Scope = Literal["tenant", "task"]


@dataclass
class BudgetDenial:
    scope: Scope
    dimension: Literal["usd", "tokens"]
    used: float
    limit: float


def _exceeded(b: Budget | None, t: Totals) -> tuple[str, float, float] | None:
    if b is None:
        return None
    if b.usd is not None and t.usd >= b.usd:
        return "usd", t.usd, b.usd
    if b.tokens is not None and t.tokens >= b.tokens:
        return "tokens", t.tokens, b.tokens
    return None


async def check_budget(store: UsageStore, tenant: str, task: str | None, policy: TenantPolicy, now: dt.datetime) -> BudgetDenial | None:
    hit = _exceeded(policy.budget, await store.get(tenant_key(tenant, tenant_period(policy, now)))) if policy.budget else None
    if hit:
        return BudgetDenial("tenant", hit[0], hit[1], hit[2])  # type: ignore[arg-type]
    if task and policy.task_budget:
        hit = _exceeded(policy.task_budget, await store.get(task_key(tenant, task)))
        if hit:
            return BudgetDenial("task", hit[0], hit[1], hit[2])  # type: ignore[arg-type]
    return None


def crossed(b: Budget | None, before: Totals, after: Totals) -> list[tuple[str, int, float]]:
    out: list[tuple[str, int, float]] = []
    if b is None:
        return out
    for dim in ("usd", "tokens"):
        limit = getattr(b, dim)
        if not limit:
            continue
        for t in THRESHOLDS:
            if getattr(before, dim) < limit * t <= getattr(after, dim):
                out.append((dim, round(t * 100), float(limit)))
    return out


# ---------------------------------------------------------------- events
class EventSink(Protocol):
    async def emit(self, event: dict[str, Any]) -> None: ...


def envelope(event_type: str, tenant_id: str, payload: dict[str, Any], *, task_id: str | None, correlation_id: str,
             now: dt.datetime) -> dict[str, Any]:
    """JSON form of msn.common.v1.EventEnvelope."""
    return {
        "event_id": f"evt_{uuid.uuid4().hex}", "event_type": event_type, "event_version": 1, "tenant_id": tenant_id,
        "task_id": task_id or "", "actor": "system:model-gateway", "occurred_at": now.isoformat().replace("+00:00", "Z"),
        "correlation_id": correlation_id, "idempotency_key": f"{correlation_id}:{event_type}:{payload.get('pct', '')}{payload.get('scope', '')}{payload.get('dimension', '')}",
        "payload": payload, "schema_ref": f"msn://events/{event_type}/v1",
    }


class MemoryEventSink:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    async def emit(self, event: dict[str, Any]) -> None:
        self.events.append(event)


class LogEventSink:
    async def emit(self, event: dict[str, Any]) -> None:
        log.info("event", event_type=event["event_type"], tenant=event["tenant_id"], payload=event["payload"])


class HttpEventSink:
    """POSTs the envelope as JSON (e.g. to the platform event ingest)."""

    def __init__(self, url: str, timeout_s: float = 2.0) -> None:
        import httpx

        self.url = url
        self._client = httpx.AsyncClient(timeout=timeout_s)

    async def emit(self, event: dict[str, Any]) -> None:
        r = await self._client.post(self.url, json=event)
        r.raise_for_status()

    async def close(self) -> None:
        await self._client.aclose()


class NatsEventSink:
    """Publishes to JetStream subject `msn.<tenant>.<domain>.<event>` (ARCHITECTURE §4)."""

    def __init__(self, url: str) -> None:
        self.url = url
        self._nc: Any = None

    async def _conn(self) -> Any:
        if self._nc is None or not self._nc.is_connected:
            import nats

            self._nc = await nats.connect(self.url, connect_timeout=2, max_reconnect_attempts=1)
        return self._nc

    async def emit(self, event: dict[str, Any]) -> None:
        nc = await self._conn()
        domain, _, name = event["event_type"].partition(".")
        subject = f"msn.{event['tenant_id']}.{domain}.{name or domain}"
        await nc.publish(subject, json.dumps(event).encode(), headers={"Nats-Msg-Id": event["idempotency_key"]})

    async def close(self) -> None:
        if self._nc is not None:
            await self._nc.drain()


class CompositeEventSink:
    def __init__(self, sinks: list[EventSink]) -> None:
        self.sinks = sinks

    async def emit(self, event: dict[str, Any]) -> None:
        for s in self.sinks:
            try:
                await s.emit(event)
            except Exception as exc:  # noqa: BLE001 – telemetry never fails a request
                log.warning("event emission failed", sink=type(s).__name__, type=event["event_type"], error=str(exc)[:200])
