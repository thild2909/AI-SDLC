"""Learning effectiveness (docs/07 §11.1 memory utility, per learning memory).

For each memory: the outcome of the retrievals that INJECTED it vs. the success rate of the same role over all its
retrievals with a recorded outcome (baseline). Postgres exposes this as the view `memory.learning_effectiveness`
(migration 0050); for other stores the same numbers are computed from the retrieval / usage log.

`flag_ineffective` disputes injected learnings with enough injections and a negative uplift: they are switched to
shadow (still logged for A/B, no longer injected) via `MemoryManager.dispute` — the same path as 'wrong' feedback.
"""
from __future__ import annotations

import logging
from collections.abc import Iterable
from typing import Any

from pydantic import BaseModel

from msn_ai.memory.manager import MemoryManager
from msn_ai.memory.store.types import MemoryStore
from msn_ai.memory.types import InjectionMode, MemoryActor, MemoryDomain

log = logging.getLogger(__name__)


class LearningEffect(BaseModel):
    memory_id: str
    role: str
    injected_runs: int
    injected_successes: int
    success_rate_with: float | None
    role_success_rate: float | None
    uplift: float | None


class MemoryEffect(BaseModel):
    """Aggregate over roles (run-weighted)."""

    memory_id: str
    injected_runs: int
    injected_successes: int
    success_rate_with: float | None
    baseline: float | None
    uplift: float | None
    by_role: list[LearningEffect]


def _r(x: float | None) -> float | None:
    return None if x is None else round(x, 4)


def compute_effectiveness(store: MemoryStore, tenant_id: str) -> list[LearningEffect]:
    """Same semantics as `memory.learning_effectiveness`, from the store's retrieval + usage log."""
    retrievals = {r.retrieval_id: r for r in store.list_retrievals(tenant_id) if r.task_outcome is not None}
    base: dict[str, list[int]] = {}
    for r in retrievals.values():
        b = base.setdefault(r.role, [0, 0])
        b[0] += 1
        b[1] += 1 if r.task_outcome == "success" else 0
    used: dict[tuple[str, str], list[int]] = {}
    for u in store.list_usage(tenant_id):
        if u.mode != "inject":
            continue
        rr = retrievals.get(u.retrieval_id)
        if rr is None:
            continue
        c = used.setdefault((u.memory_id, rr.role), [0, 0])
        c[0] += 1
        c[1] += 1 if rr.task_outcome == "success" else 0
    out: list[LearningEffect] = []
    for (mid, role), (n, ok) in sorted(used.items()):
        bn, bok = base.get(role, [0, 0])
        with_rate = ok / n if n else None
        role_rate = bok / bn if bn else None
        out.append(LearningEffect(memory_id=mid, role=role, injected_runs=n, injected_successes=ok,
                                  success_rate_with=_r(with_rate), role_success_rate=_r(role_rate),
                                  uplift=_r(with_rate - role_rate) if with_rate is not None and role_rate is not None
                                  else None))
    return out


def read_effectiveness_view(store: Any, tenant_id: str) -> list[LearningEffect] | None:
    """Rows of `memory.learning_effectiveness` (Postgres store only; None when the store is not Postgres)."""
    reader = getattr(store, "_read", None)
    if getattr(store, "kind", None) != "pg" or reader is None:
        return None
    rows = reader(tenant_id, "SELECT memory_id, role, injected_runs, injected_successes, success_rate_with, "
                             "role_success_rate FROM memory.learning_effectiveness WHERE tenant_id = %s "
                             "ORDER BY memory_id, role", (tenant_id,))
    out: list[LearningEffect] = []
    for r in rows:
        w = float(r["success_rate_with"]) if r["success_rate_with"] is not None else None
        b = float(r["role_success_rate"]) if r["role_success_rate"] is not None else None
        out.append(LearningEffect(memory_id=r["memory_id"], role=r["role"], injected_runs=int(r["injected_runs"]),
                                  injected_successes=int(r["injected_successes"]), success_rate_with=w,
                                  role_success_rate=b, uplift=_r(w - b) if w is not None and b is not None else None))
    return out


def effectiveness(store: MemoryStore, tenant_id: str, *, memory_ids: Iterable[str] | None = None,
                  learning_only: bool = True) -> list[MemoryEffect]:
    """Per-memory effectiveness (view on Postgres, computed elsewhere), aggregated over roles."""
    rows: list[LearningEffect] | None = None
    try:
        rows = read_effectiveness_view(store, tenant_id)
    except Exception as exc:  # noqa: BLE001 - view unavailable (older schema) → compute from the log
        log.warning("memory.learning_effectiveness unavailable (%s); computing from usage log", exc)
    if rows is None:
        rows = compute_effectiveness(store, tenant_id)
    wanted = set(memory_ids) if memory_ids is not None else None
    by_mem: dict[str, list[LearningEffect]] = {}
    for e in rows:
        if wanted is None or e.memory_id in wanted:
            by_mem.setdefault(e.memory_id, []).append(e)
    out: list[MemoryEffect] = []
    for mid, effs in sorted(by_mem.items()):
        if learning_only:
            cur = store.get_current(tenant_id, mid)
            if cur is None or cur.domain != MemoryDomain.LEARNING:
                continue
        n = sum(e.injected_runs for e in effs)
        ok = sum(e.injected_successes for e in effs)
        based = [(e.role_success_rate, e.injected_runs) for e in effs if e.role_success_rate is not None]
        bn = sum(runs for _, runs in based)
        baseline = sum(rate * runs for rate, runs in based) / bn if bn else None
        with_rate = ok / n if n else None
        out.append(MemoryEffect(memory_id=mid, injected_runs=n, injected_successes=ok, success_rate_with=_r(with_rate),
                                baseline=_r(baseline), by_role=effs,
                                uplift=_r(with_rate - baseline) if with_rate is not None and baseline is not None
                                else None))
    return out


def flag_ineffective(manager: MemoryManager, actor: MemoryActor, *, min_injections: int = 5,
                     max_uplift: float = 0.0) -> list[str]:
    """Dispute (→ shadow) injected learning memories with ≥ `min_injections` injected runs and uplift < `max_uplift`.
    Returns the disputed memory ids."""
    sys = manager.system_actor(actor).model_copy(update={"principal": "system:learning-effectiveness"})
    out: list[str] = []
    for e in effectiveness(manager.store, actor.tenant_id):
        if e.injected_runs < min_injections or e.uplift is None or not e.uplift < max_uplift:
            continue
        cur = manager.store.get_current(actor.tenant_id, e.memory_id)
        if cur is None or cur.injection_mode != InjectionMode.INJECT:
            continue
        if manager.dispute(sys, e.memory_id, f"ineffective learning: uplift {e.uplift:+.3f} over "
                                             f"{e.injected_runs} injected runs (baseline {e.baseline})"):
            out.append(e.memory_id)
    return out


__all__ = ["LearningEffect", "MemoryEffect", "compute_effectiveness", "effectiveness", "flag_ineffective",
           "read_effectiveness_view"]
