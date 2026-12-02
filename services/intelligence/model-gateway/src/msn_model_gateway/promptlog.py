"""Opt-in prompt/completion log (migration 0060, `llm.prompt_logs` + `llm.prompt_log_settings`).

Off by default. When a tenant enables it (admin API `PUT /admin/prompt-log/settings`, or `TenantPolicy.prompt_log` in
the gateway config), every sampled chat/messages call that reached the route plan stores:

  * the request messages (+ Anthropic `system`) **after** LLM_REQUEST redaction and a second, unconditional secret + PII
    pass (a tenant that disabled `redact_pii` for the model call still gets PII-free logs);
  * the completion text (non-streamed body or joined stream text), secret + PII redacted;
  * truncated to `min(max_chars, max_context_tokens × 4)` characters each (most recent messages are kept first);
  * sealed with the platform envelope scheme (AES-256-GCM DEK wrapped by the KEK, AAD bound to tenant + log id);
  * linked to the usage ledger by `(tenant_id, request_id)` and to the distributed trace by `trace_id`;
  * with `expires_at = created_at + retention_days` — the purge loop deletes expired rows.

Never logged: tenants whose (effective) policy has `zdr_required`, embeddings, binary / thinking blocks (replaced by a
`{"type": …, "omitted": true}` marker), calls refused before routing (auth, unknown tenant, rate limit, budget).
Logging never fails or delays a call beyond the store write; errors are counted and logged.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import hashlib
import json
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from typing import Any, Literal, Protocol

import structlog

from .config import PromptLogPolicy, TenantPolicy
from .envelope import Keyring, open_envelope, seal
from .redaction import Redactor, redact_text

log = structlog.get_logger(__name__)
APP_ROLE = "aeip_app"
SettingsSource = Literal["admin", "config", "default"]
_OMIT_BLOCK_TYPES = frozenset({"thinking", "redacted_thinking", "image", "image_url", "document", "input_audio", "file"})
_MAX_QUERY_LIMIT = 200
#: structural keys: never truncated and not counted (roles, ids, block types keep the conversation shape)
_STRUCT_KEYS = frozenset({"role", "type", "id", "name", "tool_call_id", "tool_use_id", "model", "omitted"})


def purpose(log_id: str) -> str:
    return f"prompt-log:{log_id}"


def sampled(request_id: str, rate: float) -> bool:
    """Deterministic sampling: the same request id is always in or out (replicas agree; tests are reproducible)."""
    if rate >= 1.0:
        return True
    if rate <= 0.0:
        return False
    h = int.from_bytes(hashlib.sha256(request_id.encode()).digest()[:8], "big")
    return h / 2**64 < rate


def char_cap(p: PromptLogPolicy, tenant: TenantPolicy) -> int:
    """Stored characters per field: the log never holds more than the tenant may send to a model (chars/4 estimate)."""
    return max(1, min(p.max_chars, tenant.max_context_tokens * 4))


def strip_blocks(v: Any, depth: int = 0) -> Any:
    """Drop binary payloads and thinking blocks (signatures, images, files) — markers keep the conversation shape."""
    if depth > 40:
        return None
    if isinstance(v, list):
        return [strip_blocks(x, depth + 1) for x in v]
    if isinstance(v, dict):
        t = v.get("type")
        if isinstance(t, str) and t in _OMIT_BLOCK_TYPES:
            return {"type": t, "omitted": True}
        return {k: strip_blocks(x, depth + 1) for k, x in v.items() if k not in ("signature", "cache_control")}
    return v


def string_chars(v: Any) -> int:
    if isinstance(v, str):
        return len(v)
    if isinstance(v, list):
        return sum(string_chars(x) for x in v)
    if isinstance(v, dict):
        return sum(string_chars(x) for k, x in v.items() if k not in _STRUCT_KEYS)
    return 0


@dataclass
class _Budget:
    left: int
    truncated: bool = False


def _clip(v: Any, b: _Budget) -> Any:
    if isinstance(v, str):
        if len(v) <= b.left:
            b.left -= len(v)
            return v
        keep = max(0, b.left)
        b.left, b.truncated = 0, True
        return v[:keep] + f"…[truncated {len(v) - keep} chars]"
    if isinstance(v, list):  # newest first: the end of a conversation is what the model answered
        return list(reversed([_clip(x, b) for x in reversed(v)]))
    if isinstance(v, dict):
        return {k: (x if k in _STRUCT_KEYS else _clip(x, b)) for k, x in v.items()}
    return v


def truncate(v: Any, cap: int) -> tuple[Any, bool]:
    b = _Budget(cap)
    out = _clip(v, b)
    return out, b.truncated


# ---------------------------------------------------------------- records
@dataclass
class PromptLogRow:
    log_id: str
    tenant_id: str
    request_id: str
    endpoint: str
    requested_model: str
    status: str
    created_at: str
    expires_at: str
    payload: dict[str, Any]                 # sealed envelope of {"request": {...}, "completion": str | None}
    trace_id: str | None = None
    span_id: str | None = None
    project_id: str | None = None
    task_id: str | None = None
    run_id: str | None = None
    agent_role: str | None = None
    deployment: str | None = None
    prompt_chars: int = 0                   # characters before truncation (after redaction)
    completion_chars: int = 0
    truncated: bool = False
    redactions: int = 0
    stream: bool = False

    def meta(self) -> dict[str, Any]:
        d = asdict(self)
        d.pop("payload")
        return d


@dataclass
class StoredSettings:
    tenant_id: str
    policy: PromptLogPolicy
    updated_by: str
    updated_at: str


@dataclass
class PromptLogQuery:
    task_id: str | None = None
    run_id: str | None = None
    trace_id: str | None = None
    request_id: str | None = None
    project_id: str | None = None
    since: str | None = None
    before: str | None = None                # cursor: created_at of the last row of the previous page
    limit: int = 50


@dataclass
class CaptureInput:
    tenant_id: str
    policy: TenantPolicy                     # effective tenant policy of the call (zdr_required, max_context_tokens)
    request_id: str
    endpoint: str
    requested_model: str
    status: str
    request: dict[str, Any]                  # {"messages": [...], "system"?: ...} after LLM_REQUEST redaction
    completion: str | None = None
    deployment: str | None = None
    attribution: dict[str, str] = field(default_factory=dict)
    stream: bool = False
    #: findings already redacted in the LLM_REQUEST phase (added to the log pass's own count)
    request_redactions: int = 0


class PromptLogStore(Protocol):
    async def insert(self, row: PromptLogRow) -> None: ...
    async def query(self, tenant_id: str, q: PromptLogQuery) -> list[PromptLogRow]: ...
    async def get(self, tenant_id: str, log_id: str) -> PromptLogRow | None: ...
    async def purge(self, now_iso: str) -> int: ...
    async def get_settings(self, tenant_id: str) -> StoredSettings | None: ...
    async def put_settings(self, s: StoredSettings) -> None: ...


def _match(r: PromptLogRow, q: PromptLogQuery) -> bool:
    return all((
        q.task_id is None or r.task_id == q.task_id, q.run_id is None or r.run_id == q.run_id,
        q.trace_id is None or r.trace_id == q.trace_id, q.request_id is None or r.request_id == q.request_id,
        q.project_id is None or r.project_id == q.project_id, q.since is None or r.created_at >= q.since,
        q.before is None or r.created_at < q.before))


class InMemoryPromptLogStore:
    def __init__(self) -> None:
        self.rows: list[PromptLogRow] = []
        self.settings: dict[str, StoredSettings] = {}

    async def insert(self, row: PromptLogRow) -> None:
        self.rows.append(row)

    async def query(self, tenant_id: str, q: PromptLogQuery) -> list[PromptLogRow]:
        rows = [r for r in self.rows if r.tenant_id == tenant_id and _match(r, q)]
        return sorted(rows, key=lambda r: r.created_at, reverse=True)[: q.limit]

    async def get(self, tenant_id: str, log_id: str) -> PromptLogRow | None:
        return next((r for r in self.rows if r.tenant_id == tenant_id and r.log_id == log_id), None)

    async def purge(self, now_iso: str) -> int:
        before = len(self.rows)
        self.rows = [r for r in self.rows if r.expires_at > now_iso]
        return before - len(self.rows)

    async def get_settings(self, tenant_id: str) -> StoredSettings | None:
        return self.settings.get(tenant_id)

    async def put_settings(self, s: StoredSettings) -> None:
        self.settings[s.tenant_id] = s


_COLS = ("log_id", "tenant_id", "request_id", "endpoint", "requested_model", "status", "created_at", "expires_at",
         "trace_id", "span_id", "project_id", "task_id", "run_id", "agent_role", "deployment", "prompt_chars",
         "completion_chars", "truncated", "redactions", "stream")


def _iso(v: Any) -> str:
    return v.isoformat().replace("+00:00", "Z") if hasattr(v, "isoformat") else str(v)


class PgPromptLogStore:
    """`llm.prompt_logs` / `llm.prompt_log_settings` under RLS (tenant transaction + `SET LOCAL ROLE aeip_app`). The
    purge runs without a tenant and with `app.prompt_log_purge=on`: policies `purge_expired(_select)` let the app role
    see and delete only rows whose `expires_at` passed."""

    def __init__(self, url: str) -> None:
        self.url = url
        self._pool: Any = None
        self._lock = threading.Lock()

    def _p(self) -> Any:
        with self._lock:
            if self._pool is None:
                from psycopg.rows import dict_row
                from psycopg_pool import ConnectionPool

                self._pool = ConnectionPool(self.url, min_size=1, max_size=4, kwargs={"row_factory": dict_row},
                                            open=True, timeout=5)
            return self._pool

    @contextmanager
    def _tx(self, tenant_id: str | None) -> Iterator[Any]:
        with self._p().connection() as conn, conn.transaction():
            conn.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id or "",))
            conn.execute(f"SET LOCAL ROLE {APP_ROLE}")
            yield conn

    def _row(self, r: dict[str, Any]) -> PromptLogRow:
        d = {k: r.get(k) for k in _COLS}
        d["created_at"], d["expires_at"] = _iso(d["created_at"]), _iso(d["expires_at"])
        p = r.get("payload")
        d["payload"] = p if isinstance(p, dict) else (json.loads(p) if p else {})
        return PromptLogRow(**d)

    def _insert(self, row: PromptLogRow) -> None:
        d = asdict(row)
        cols = (*_COLS, "payload")
        vals = [d[c] for c in _COLS] + [json.dumps(row.payload)]
        with self._tx(row.tenant_id) as conn:
            conn.execute(f"INSERT INTO llm.prompt_logs ({', '.join(cols)}) VALUES ({', '.join(['%s'] * (len(cols) - 1))}, "
                         "%s::jsonb) ON CONFLICT (tenant_id, request_id) DO NOTHING", vals)

    async def insert(self, row: PromptLogRow) -> None:
        await asyncio.to_thread(self._insert, row)

    def _query(self, tenant_id: str, q: PromptLogQuery) -> list[PromptLogRow]:
        where, args = [], []
        for col in ("task_id", "run_id", "trace_id", "request_id", "project_id"):
            v = getattr(q, col)
            if v is not None:
                where.append(f"{col} = %s")
                args.append(v)
        if q.since:
            where.append("created_at >= %s")
            args.append(q.since)
        if q.before:
            where.append("created_at < %s")
            args.append(q.before)
        sql = f"SELECT {', '.join(_COLS)} FROM llm.prompt_logs"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY created_at DESC LIMIT %s"
        with self._tx(tenant_id) as conn:
            rows = conn.execute(sql, (*args, q.limit)).fetchall()
        return [self._row({**dict(r), "payload": {}}) for r in rows]

    async def query(self, tenant_id: str, q: PromptLogQuery) -> list[PromptLogRow]:
        return await asyncio.to_thread(self._query, tenant_id, q)

    def _get(self, tenant_id: str, log_id: str) -> PromptLogRow | None:
        with self._tx(tenant_id) as conn:
            r = conn.execute(f"SELECT {', '.join(_COLS)}, payload FROM llm.prompt_logs WHERE log_id = %s", (log_id,)).fetchone()
        return self._row(dict(r)) if r else None

    async def get(self, tenant_id: str, log_id: str) -> PromptLogRow | None:
        return await asyncio.to_thread(self._get, tenant_id, log_id)

    def _purge(self, now_iso: str) -> int:
        with self._tx(None) as conn:
            conn.execute("SELECT set_config('app.prompt_log_purge', 'on', true)")  # RLS policies purge_expired(_select)
            cur = conn.execute("DELETE FROM llm.prompt_logs WHERE expires_at <= %s", (now_iso,))
            return int(cur.rowcount or 0)

    async def purge(self, now_iso: str) -> int:
        return await asyncio.to_thread(self._purge, now_iso)

    def _get_settings(self, tenant_id: str) -> StoredSettings | None:
        with self._tx(tenant_id) as conn:
            r = conn.execute("SELECT enabled, sample_rate, max_chars, retention_days, updated_by, updated_at "
                             "FROM llm.prompt_log_settings").fetchone()
        if not r:
            return None
        p = PromptLogPolicy(enabled=r["enabled"], sample_rate=float(r["sample_rate"]), max_chars=r["max_chars"],
                            retention_days=r["retention_days"])
        return StoredSettings(tenant_id, p, r["updated_by"], _iso(r["updated_at"]))

    async def get_settings(self, tenant_id: str) -> StoredSettings | None:
        return await asyncio.to_thread(self._get_settings, tenant_id)

    def _put_settings(self, s: StoredSettings) -> None:
        p = s.policy
        with self._tx(s.tenant_id) as conn:
            conn.execute(
                "INSERT INTO llm.prompt_log_settings (tenant_id, enabled, sample_rate, max_chars, retention_days, updated_by, "
                "updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s) ON CONFLICT (tenant_id) DO UPDATE SET enabled = EXCLUDED.enabled, "
                "sample_rate = EXCLUDED.sample_rate, max_chars = EXCLUDED.max_chars, retention_days = EXCLUDED.retention_days, "
                "updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at",
                (s.tenant_id, p.enabled, p.sample_rate, p.max_chars, p.retention_days, s.updated_by, s.updated_at))

    async def put_settings(self, s: StoredSettings) -> None:
        await asyncio.to_thread(self._put_settings, s)

    async def close(self) -> None:
        if self._pool is not None:
            self._pool.close()


# ---------------------------------------------------------------- service
@dataclass
class Effective:
    policy: PromptLogPolicy
    source: SettingsSource
    active: bool                              # enabled and not blocked
    blocked_reason: str | None = None
    updated_by: str | None = None
    updated_at: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {"enabled": self.policy.enabled, "active": self.active, "sample_rate": self.policy.sample_rate,
                "max_chars": self.policy.max_chars, "retention_days": self.policy.retention_days, "source": self.source,
                "blocked_reason": self.blocked_reason, "updated_by": self.updated_by, "updated_at": self.updated_at}


class PromptLogger:
    def __init__(self, store: PromptLogStore, keyring: Keyring, redactor: Redactor, clock: Callable[[], float] = time.time,
                 *, settings_ttl_s: float = 30.0, on_error: Callable[[], None] | None = None,
                 on_logged: Callable[[str], None] | None = None) -> None:
        self.store = store
        self.keyring = keyring
        self.redactor = redactor
        self.clock = clock
        self.ttl = settings_ttl_s
        self.on_error = on_error
        self.on_logged = on_logged
        self._cache: dict[str, tuple[float, StoredSettings | None]] = {}

    def _now(self) -> dt.datetime:
        return dt.datetime.fromtimestamp(self.clock(), tz=dt.UTC)

    async def stored(self, tenant_id: str) -> StoredSettings | None:
        now = time.monotonic()
        hit = self._cache.get(tenant_id)
        if hit is not None and now - hit[0] < self.ttl:
            return hit[1]
        try:
            s = await self.store.get_settings(tenant_id)
        except Exception as e:  # noqa: BLE001 - settings unavailable: fall back to the last known value (or config)
            log.warning("prompt log settings lookup failed", tenant=tenant_id, error=str(e)[:200])
            return hit[1] if hit else None
        self._cache[tenant_id] = (now, s)
        return s

    async def effective(self, tenant_id: str, tenant: TenantPolicy) -> Effective:
        s = await self.stored(tenant_id)
        if s is not None:
            eff = Effective(s.policy, "admin", s.policy.enabled, updated_by=s.updated_by, updated_at=s.updated_at)
        elif tenant.prompt_log != PromptLogPolicy():
            eff = Effective(tenant.prompt_log, "config", tenant.prompt_log.enabled)
        else:
            eff = Effective(PromptLogPolicy(), "default", False)
        if tenant.zdr_required:
            eff.active, eff.blocked_reason = False, "zdr_required"
        return eff

    async def put_settings(self, tenant_id: str, tenant: TenantPolicy, p: PromptLogPolicy, actor: str) -> Effective:
        if p.enabled and tenant.zdr_required:
            raise PromptLogRefused("prompt logging cannot be enabled for a zero-data-retention (zdr_required) tenant")
        await self.store.put_settings(StoredSettings(tenant_id, p, actor, self._now().isoformat().replace("+00:00", "Z")))
        self._cache.pop(tenant_id, None)
        return await self.effective(tenant_id, tenant)

    async def capture(self, c: CaptureInput) -> PromptLogRow | None:
        """Store one call if the tenant opted in and it is sampled. Never raises."""
        try:
            if c.policy.zdr_required or c.endpoint == "embeddings":
                return None
            eff = await self.effective(c.tenant_id, c.policy)
            if not eff.active or not sampled(c.request_id, eff.policy.sample_rate):
                return None
            row = await self._build(c, eff.policy)
            await self.store.insert(row)
            if self.on_logged:
                self.on_logged(c.tenant_id)
            return row
        except Exception as e:  # noqa: BLE001 - the prompt log never fails a call
            log.error("prompt log write failed", tenant=c.tenant_id, error=str(e)[:300])
            if self.on_error:
                self.on_error()
            return None

    async def _build(self, c: CaptureInput, p: PromptLogPolicy) -> PromptLogRow:
        cap = char_cap(p, c.policy)
        req = strip_blocks({k: v for k, v in c.request.items() if k in ("messages", "system") and v is not None})
        req, report = await self.redactor.redact_request(req, secrets=True, pii=True, fields=("messages", "system"))
        prompt_chars = string_chars(req)
        req, t1 = truncate(req, cap)
        completion, comp_chars, t2, comp_red = None, 0, False, 0
        if c.completion is not None:
            red, f = redact_text(c.completion, secrets=True, pii=True)
            comp_chars, comp_red = len(red), sum(f.values())
            completion, t2 = truncate(red, cap)
        now = self._now()
        log_id = uuid.uuid4().hex
        payload = seal(self.keyring, c.tenant_id, purpose(log_id),
                       json.dumps({"request": req, "completion": completion}, separators=(",", ":")))
        a = c.attribution
        return PromptLogRow(
            log_id=log_id, tenant_id=c.tenant_id, request_id=c.request_id, endpoint=c.endpoint,
            requested_model=c.requested_model[:200], status=c.status, created_at=now.isoformat().replace("+00:00", "Z"),
            expires_at=(now + dt.timedelta(days=p.retention_days)).isoformat().replace("+00:00", "Z"), payload=payload,
            trace_id=a.get("trace_id"), span_id=a.get("span_id"), project_id=a.get("project_id"), task_id=a.get("task_id"),
            run_id=a.get("run_id"), agent_role=a.get("agent_role"), deployment=c.deployment, prompt_chars=prompt_chars,
            completion_chars=comp_chars, truncated=t1 or t2, redactions=c.request_redactions + report.total + comp_red, stream=c.stream)

    def open(self, row: PromptLogRow) -> dict[str, Any]:
        return json.loads(open_envelope(self.keyring, row.tenant_id, purpose(row.log_id), row.payload))

    async def purge(self) -> int:
        try:
            return await self.store.purge(self._now().isoformat().replace("+00:00", "Z"))
        except Exception as e:  # noqa: BLE001
            log.warning("prompt log purge failed", error=str(e)[:200])
            return 0


class PromptLogRefused(ValueError):
    pass


def query_limit(v: int | None) -> int:
    return max(1, min(int(v or 50), _MAX_QUERY_LIMIT))
