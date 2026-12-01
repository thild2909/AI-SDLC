"""Periodic memory maintenance (docs/07 §9): `MemoryManager.sweep()` per tenant — TTL expiry, due revalidation,
decay → archive, stale-candidate rejection.

Tenants are enumerated from the store (`list_tenants()`); each tenant is swept with its own system actor, so a
failure in one tenant is logged and never stops the others (and never leaks across tenants). Started by
`server_main.start()` (MSN_MEMORY_SWEEP_INTERVAL_SEC, default 3600; 0 disables; disabled when MSN_ENV=test). The first
sweep runs one interval after start-up.
"""
from __future__ import annotations

import logging
import threading
from dataclasses import dataclass, field
from typing import Any

from msn_ai.core.vocabulary import AgentRole

from .types import MemoryActor

log = logging.getLogger(__name__)
SWEEP_PRINCIPAL = "system:memory-sweeper"


@dataclass
class SweepRun:
    swept: dict[str, Any] = field(default_factory=dict)   # tenant → SweepReport
    errors: dict[str, str] = field(default_factory=dict)  # tenant → error


def sweep_all(manager: Any, as_of: str | None = None) -> SweepRun:
    run = SweepRun()
    lister = getattr(manager.store, "list_tenants", None)
    if lister is None:
        log.warning("memory store %s cannot enumerate tenants; sweep skipped", type(manager.store).__name__)
        return run
    try:
        tenants = list(lister())
    except Exception as exc:  # noqa: BLE001 - store unavailable: try again next interval
        log.warning("memory sweep: tenant enumeration failed: %s", exc)
        run.errors["*"] = f"{type(exc).__name__}: {exc}"
        return run
    for tenant in tenants:
        actor = MemoryActor(tenant_id=tenant, project_id=None, principal=SWEEP_PRINCIPAL, role=AgentRole.ORCHESTRATOR)
        try:
            rep = manager.sweep(actor, as_of)
            run.swept[tenant] = rep
            n = len(rep.expired) + len(rep.decayed) + len(rep.archived) + len(rep.rejected_stale)
            if n or rep.revalidation.checked:
                log.info("memory sweep tenant=%s expired=%d decayed=%d archived=%d rejected_stale=%d revalidated=%d",
                         tenant, len(rep.expired), len(rep.decayed), len(rep.archived), len(rep.rejected_stale),
                         rep.revalidation.checked)
        except Exception as exc:
            log.exception("memory sweep failed for tenant %s", tenant)
            run.errors[tenant] = f"{type(exc).__name__}: {exc}"
    return run


class MemorySweeper:
    """Daemon thread calling `sweep_all` every `interval_s` seconds until `stop()`."""

    def __init__(self, manager: Any, interval_s: float) -> None:
        if interval_s <= 0:
            raise ValueError("interval_s must be > 0")
        self.manager = manager
        self.interval = interval_s
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.last: SweepRun | None = None

    def start(self) -> MemorySweeper:
        self._thread = threading.Thread(target=self._loop, name="msn-memory-sweeper", daemon=True)
        self._thread.start()
        return self

    def _loop(self) -> None:
        while not self._stop.wait(self.interval):
            self.last = sweep_all(self.manager)

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout)


__all__ = ["MemorySweeper", "SweepRun", "sweep_all"]
