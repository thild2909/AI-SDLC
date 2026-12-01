"""Per-tenant rate limits from the routing override (requests / tokens per minute), sliding 60 s window, per process.

Multi-replica deployments divide the limit by the replica count operationally (documented deviation); budgets remain
the shared (Redis) control. A hit is answered with 429 `rate_limit_exceeded` + `retry-after` and recorded in the
usage ledger with status `rate_limited`.
"""
from __future__ import annotations

from collections import deque
from collections.abc import Callable
from dataclasses import dataclass

from .overrides import RateLimit

WINDOW_S = 60.0


@dataclass(frozen=True)
class RateDecision:
    allowed: bool
    dimension: str | None = None
    retry_after_s: int = 0
    limit: int = 0
    used: int = 0


class RateLimiter:
    def __init__(self, clock: Callable[[], float]) -> None:
        self.clock = clock
        self._req: dict[str, deque[float]] = {}
        self._tok: dict[str, deque[tuple[float, int]]] = {}

    def _trim(self, tenant: str, now: float) -> None:
        q = self._req.setdefault(tenant, deque())
        while q and now - q[0] >= WINDOW_S:
            q.popleft()
        t = self._tok.setdefault(tenant, deque())
        while t and now - t[0][0] >= WINDOW_S:
            t.popleft()

    def check(self, tenant: str, limit: RateLimit | None, est_tokens: int) -> RateDecision:
        """Admit (and count) one request estimated at `est_tokens`, or refuse it without counting."""
        if limit is None or (limit.requests_per_minute is None and limit.tokens_per_minute is None):
            return RateDecision(True)
        now = self.clock()
        self._trim(tenant, now)
        q, t = self._req[tenant], self._tok[tenant]
        if limit.requests_per_minute is not None and len(q) >= limit.requests_per_minute:
            return RateDecision(False, "requests", max(1, int(WINDOW_S - (now - q[0]) + 0.999)), limit.requests_per_minute, len(q))
        used = sum(n for _, n in t)
        if limit.tokens_per_minute is not None and t and used + est_tokens > limit.tokens_per_minute:
            return RateDecision(False, "tokens", max(1, int(WINDOW_S - (now - t[0][0]) + 0.999)), limit.tokens_per_minute, used)
        q.append(now)
        t.append((now, est_tokens))
        return RateDecision(True)

    def settle(self, tenant: str, est_tokens: int, actual_tokens: int) -> None:
        """Replace the estimate of the latest request with the metered token count."""
        t = self._tok.get(tenant)
        if not t:
            return
        for i in range(len(t) - 1, -1, -1):
            if t[i][1] == est_tokens:
                t[i] = (t[i][0], actual_tokens)
                return
