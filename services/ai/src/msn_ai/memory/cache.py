"""Caches that participate in forget invalidation (docs/07 §9 forgetting correctness: DB, vector, graph, cache,
cached context packages). Each cache entry records the memory ids it was derived from; `invalidate` (CacheInvalidator)
drops every entry referencing a forgotten / superseded / retired memory.

- `InMemoryContextCache`: process-local (tests, dev).
- `RedisMemoryCache`: Redis store 1 (docs/07 §5) — values with TTL + per-memory reverse index sets.
"""
from __future__ import annotations

import logging
import threading
from collections.abc import Sequence
from typing import Any, Protocol

log = logging.getLogger(__name__)


class MemoryCache(Protocol):
    def put(self, key: str, tenant_id: str, memory_ids: Sequence[str], value: str, ttl_seconds: int | None = None) -> None: ...
    def get(self, key: str) -> str | None: ...
    def delete(self, key: str) -> None: ...
    def references(self, tenant_id: str, memory_id: str) -> bool: ...
    def invalidate(self, *, tenant_id: str, memory_ids: list[str], reason: str) -> None: ...


class InMemoryContextCache:
    def __init__(self) -> None:
        self._entries: dict[str, tuple[str, frozenset[str], str]] = {}
        self._lock = threading.Lock()

    def put(self, key: str, tenant_id: str, memory_ids: Sequence[str], value: str, ttl_seconds: int | None = None) -> None:
        with self._lock:
            self._entries[key] = (tenant_id, frozenset(memory_ids), value)

    def get(self, key: str) -> str | None:
        e = self._entries.get(key)
        return e[2] if e else None

    def delete(self, key: str) -> None:
        with self._lock:
            self._entries.pop(key, None)

    def keys_referencing(self, tenant_id: str, memory_id: str) -> list[str]:
        return [k for k, (t, ids, _) in self._entries.items() if t == tenant_id and memory_id in ids]

    def references(self, tenant_id: str, memory_id: str) -> bool:
        return bool(self.keys_referencing(tenant_id, memory_id))

    def invalidate(self, *, tenant_id: str, memory_ids: list[str], reason: str) -> None:
        drop = set(memory_ids)
        with self._lock:
            for k in [k for k, (t, ids, _) in self._entries.items() if t == tenant_id and ids & drop]:
                del self._entries[k]

    @property
    def size(self) -> int:
        return len(self._entries)


class RedisMemoryCache:
    """Redis-backed cache. Keys: `<ns>:v:<key>` (value, TTL) and `<ns>:ref:<tenant>:<memory_id>` (set of keys).

    Redis being down degrades to cache misses for reads. A failed invalidation raises (so `forget` can fail loudly)
    AND is queued: queued invalidations are flushed before any later read/write of this cache, so a stale entry is
    never served by this process once Redis is back (other processes are bounded by the TTL).
    """

    def __init__(self, client: Any = None, *, url: str | None = None, namespace: str = "msn:mem",
                 default_ttl_seconds: int = 24 * 3600) -> None:
        if client is None:
            import redis

            from msn_ai.core.settings import get_settings

            client = redis.Redis.from_url(url or get_settings().redis_url, decode_responses=True,
                                          socket_timeout=2, socket_connect_timeout=2)
        self.r = client
        self.ns = namespace
        self.ttl = default_ttl_seconds
        self._pending: list[tuple[str, str]] = []
        self._lock = threading.Lock()

    @property
    def pending_invalidations(self) -> int:
        return len(self._pending)

    def _flush(self) -> None:
        with self._lock:
            while self._pending:
                t, mid = self._pending[0]
                self._invalidate_one(t, mid)
                self._pending.pop(0)

    def _invalidate_one(self, tenant_id: str, memory_id: str) -> None:
        rk = self._rk(tenant_id, memory_id)
        keys = [str(k) for k in (self.r.smembers(rk) or set())]
        pipe = self.r.pipeline()
        for k in keys:
            pipe.delete(self._vk(k))
        pipe.delete(rk)
        pipe.execute()

    def _vk(self, key: str) -> str:
        return f"{self.ns}:v:{key}"

    def _rk(self, tenant_id: str, memory_id: str) -> str:
        return f"{self.ns}:ref:{tenant_id}:{memory_id}"

    def put(self, key: str, tenant_id: str, memory_ids: Sequence[str], value: str, ttl_seconds: int | None = None) -> None:
        ttl = ttl_seconds or self.ttl
        self._flush()
        pipe = self.r.pipeline()
        pipe.set(self._vk(key), value, ex=ttl)
        for mid in memory_ids:
            rk = self._rk(tenant_id, mid)
            pipe.sadd(rk, key)
            pipe.expire(rk, ttl)
        pipe.execute()

    def get(self, key: str) -> str | None:
        try:
            self._flush()
            v = self.r.get(self._vk(key))
        except Exception as exc:  # noqa: BLE001 - cache read failure → miss, caller falls back to the store
            log.warning("redis get failed (%s); cache miss", type(exc).__name__)
            return None
        return None if v is None else str(v)

    def delete(self, key: str) -> None:
        self.r.delete(self._vk(key))

    def references(self, tenant_id: str, memory_id: str) -> bool:
        self._flush()
        keys = self.r.smembers(self._rk(tenant_id, memory_id)) or set()
        return any(self.r.exists(self._vk(str(k))) for k in keys)

    def invalidate(self, *, tenant_id: str, memory_ids: list[str], reason: str) -> None:
        with self._lock:
            self._pending.extend((tenant_id, mid) for mid in memory_ids)
        self._flush()


class FakeRedis:
    """Minimal in-process stand-in for the redis client API used by RedisMemoryCache (unit tests)."""

    def __init__(self) -> None:
        self.data: dict[str, Any] = {}
        self.down = False

    def _chk(self) -> None:
        if self.down:
            raise ConnectionError("redis down")

    def pipeline(self) -> _FakePipe:
        return _FakePipe(self)

    def set(self, k: str, v: str, ex: int | None = None) -> None:
        self._chk()
        self.data[k] = v

    def get(self, k: str) -> Any:
        self._chk()
        v = self.data.get(k)
        return v if isinstance(v, str) else None

    def delete(self, *ks: str) -> None:
        self._chk()
        for k in ks:
            self.data.pop(k, None)

    def sadd(self, k: str, *vs: str) -> None:
        self._chk()
        s = self.data.setdefault(k, set())
        s.update(vs)

    def smembers(self, k: str) -> frozenset[str]:
        self._chk()
        v = self.data.get(k)
        return frozenset(v) if isinstance(v, set) else frozenset()

    def expire(self, k: str, ttl: int) -> None:
        self._chk()

    def exists(self, k: str) -> int:
        self._chk()
        return 1 if k in self.data else 0


class _FakePipe:
    def __init__(self, r: FakeRedis) -> None:
        self.r = r
        self.ops: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []

    def __getattr__(self, name: str) -> Any:
        def rec(*a: Any, **kw: Any) -> _FakePipe:
            self.ops.append((name, a, kw))
            return self
        return rec

    def execute(self) -> list[Any]:
        return [getattr(self.r, n)(*a, **kw) for n, a, kw in self.ops]
