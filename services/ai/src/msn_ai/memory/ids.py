"""Deterministic ids, clocks, ISO timestamps and hashing helpers (inject for tests)."""
from __future__ import annotations

import hashlib
import json
import os
import time
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

DAY_MS = 86_400_000
_CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz"


class Clock(Protocol):
    def now(self) -> datetime: ...


class SystemClock:
    def now(self) -> datetime:
        return datetime.now(UTC)


class ManualClock:
    """Manually-advanced clock for deterministic tests and simulations."""

    def __init__(self, start: str | datetime = "2026-01-01T00:00:00.000Z") -> None:
        self._t = parse_iso(start) if isinstance(start, str) else start.astimezone(UTC)

    def now(self) -> datetime:
        return self._t

    def set(self, at: str | datetime) -> None:
        self._t = parse_iso(at) if isinstance(at, str) else at.astimezone(UTC)

    def advance(self, *, ms: float = 0, seconds: float = 0, minutes: float = 0, hours: float = 0,
                days: float = 0) -> datetime:
        self._t = self._t + timedelta(milliseconds=ms, seconds=seconds, minutes=minutes, hours=hours, days=days)
        return self._t


def to_iso(dt: datetime) -> str:
    d = dt.astimezone(UTC)
    return d.strftime("%Y-%m-%dT%H:%M:%S.") + f"{d.microsecond // 1000:03d}Z"


def parse_iso(s: str) -> datetime:
    t = s.strip()
    if t.endswith("Z"):
        t = t[:-1] + "+00:00"
    d = datetime.fromisoformat(t)
    if d.tzinfo is None:
        d = d.replace(tzinfo=UTC)
    return d.astimezone(UTC)


def norm_iso(s: str) -> str:
    """Normalise any ISO timestamp to the canonical `YYYY-MM-DDTHH:MM:SS.mmmZ` UTC form."""
    return to_iso(parse_iso(s))


def ms(s: str) -> float:
    return parse_iso(s).timestamp() * 1000.0


def add_days(iso: str, days: float) -> str:
    return to_iso(parse_iso(iso) + timedelta(days=days))


def days_between(a: str, b: str) -> float:
    return (ms(b) - ms(a)) / DAY_MS


class IdGenerator(Protocol):
    def next(self, prefix: str) -> str: ...


class UlidIds:
    """Time-ordered ids `<prefix>_<ulid>` (48-bit ms timestamp + 80 random bits, Crockford base32, lowercase)."""

    def next(self, prefix: str) -> str:
        n = (int(time.time() * 1000) << 80) | int.from_bytes(os.urandom(10), "big")
        chars = []
        for _ in range(26):
            chars.append(_CROCKFORD[n & 31])
            n >>= 5
        return f"{prefix}_{''.join(reversed(chars))}"


class SequentialIds:
    """Deterministic sequential ids: `mem_<seed>000001`, …"""

    def __init__(self, seed: str = "") -> None:
        self._seed = seed
        self._n = 0

    def next(self, prefix: str) -> str:
        self._n += 1
        return f"{prefix}_{self._seed}{self._n:06d}"


def sequential_ids(seed: str = "") -> SequentialIds:
    return SequentialIds(seed)


# ---------------------------------------------------------------- hashing
def sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _sort_deep(v: Any) -> Any:
    if isinstance(v, dict):
        return {k: _sort_deep(v[k]) for k in sorted(v) if v[k] is not None}
    if isinstance(v, (list, tuple)):
        return [_sort_deep(x) for x in v]
    return v


def canonical_json(value: Any) -> str:
    """Deterministic JSON (sorted keys, no whitespace, None-valued keys dropped like JSON.stringify drops undefined)."""
    return json.dumps(_sort_deep(value), sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def hash_object(value: Any) -> str:
    return sha256(canonical_json(value))
