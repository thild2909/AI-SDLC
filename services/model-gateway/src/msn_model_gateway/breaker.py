"""Per-provider circuit breaker (docs/04 §6, AX ladder): deterministic failures (401/403/404) trip immediately,
transient failures (408/409/429/5xx/network) trip after N consecutive, cooldown ladder 1 → 5 → 30 min; half-open
admits exactly one probe. Client errors (other 4xx) neither trip nor fail over."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

Outcome = Literal["ok", "client_error", "deterministic", "transient"]
State = Literal["closed", "open", "half_open"]


def classify_status(status: int | None) -> Outcome:
    if status is None:
        return "transient"  # connection error / timeout without HTTP status
    if 200 <= status < 300:
        return "ok"
    if status in (401, 403, 404):
        return "deterministic"
    if status in (408, 409, 429) or status >= 500:
        return "transient"
    return "client_error"


@dataclass
class ProviderBreaker:
    provider: str
    transient_threshold: int
    ladder_s: tuple[float, ...]
    state: State = "closed"
    consecutive_transient: int = 0
    trips: int = 0
    open_until: float = 0.0
    probe_in_flight: bool = False
    last_reason: str = ""

    def try_acquire(self, now: float) -> bool:
        if self.state == "closed":
            return True
        if self.state == "open":
            if now < self.open_until:
                return False
            self.state = "half_open"
            self.probe_in_flight = False
        if self.probe_in_flight:
            return False
        self.probe_in_flight = True
        return True

    def release(self) -> None:
        self.probe_in_flight = False

    def on_success(self) -> None:
        self.state = "closed"
        self.consecutive_transient = 0
        self.trips = 0
        self.probe_in_flight = False
        self.last_reason = ""

    def on_failure(self, kind: Outcome, now: float, reason: str) -> None:
        if kind == "client_error":
            self.release()
            return
        self.last_reason = reason
        if kind == "deterministic" or self.state == "half_open":
            self._trip(now)
            return
        self.consecutive_transient += 1
        if self.consecutive_transient >= self.transient_threshold:
            self._trip(now)

    def _trip(self, now: float) -> None:
        cooldown = self.ladder_s[min(self.trips, len(self.ladder_s) - 1)]
        self.trips += 1
        self.state = "open"
        self.open_until = now + cooldown
        self.consecutive_transient = 0
        self.probe_in_flight = False

    @property
    def state_value(self) -> int:
        return {"closed": 0, "half_open": 1, "open": 2}[self.state]


class BreakerBoard:
    def __init__(self, transient_threshold: int, ladder_s: tuple[float, ...]) -> None:
        self._n, self._ladder = transient_threshold, ladder_s
        self._b: dict[str, ProviderBreaker] = {}

    def get(self, provider: str) -> ProviderBreaker:
        b = self._b.get(provider)
        if b is None:
            b = self._b[provider] = ProviderBreaker(provider, self._n, self._ladder)
        return b

    def all(self) -> list[ProviderBreaker]:
        return list(self._b.values())
