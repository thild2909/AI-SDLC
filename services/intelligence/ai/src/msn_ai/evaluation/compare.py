"""Model comparison (docs/03 §7.1 cost-aware routing, docs/09 §9): several benchmark arms that differ only in their
model pins run on PAIRED seeds (same task + version + trial ⇒ same seed), reported side by side per model.

The output feeds two consumers:
  * the Go Model Router's cost-aware routing (harness-runner internal/router): `router_table` rows
    (role, pin, category → success rate, cost per verified task, latency) — data, not code;
  * Loop C `router_weights` candidates (`CandidateKind.ROUTER_WEIGHTS`): `router_weights_payload()` is the candidate
    payload; adoption still goes through shadow → held-out → owner approval (loop_c.py).
A comparison is only as real as its runner: `simulated=True` comparisons never feed routing.
"""
from __future__ import annotations

import uuid
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from typing import Any

from pydantic import BaseModel, Field

from .catalog.configs import BenchConfig
from .metrics import rnd
from .models import BenchmarkTask
from .report import BenchmarkReport, ModelStats
from .runner import TaskRunner, run_benchmark


class ArmSummary(BaseModel):
    config: str
    config_hash: str
    report_id: str
    pins: dict[str, str] = Field(default_factory=dict)  # role → pin label ({} = router decided)
    verified_success_rate: float | None
    pass_at_1: float | None
    pass_hat_3: float | None
    cost_usd: float
    cost_per_verified_usd: float | None
    wall_minutes_p50: float | None
    wall_minutes_p95: float | None
    per_category: dict[str, float | None] = Field(default_factory=dict)
    delta_vs_reference: dict[str, float | None] = Field(default_factory=dict)  # verified / pass@1 / cost per verified


class RouterRow(BaseModel):
    """One routing observation: what a pin achieved for a role on a task category."""
    role: str
    pin: str  # adapter / tier / model label
    category: str
    trials: int
    success_rate: float | None
    cost_per_verified_usd: float | None
    wall_minutes_p50: float | None


class ModelComparison(BaseModel):
    comparison_id: str
    generated_at: str
    simulated: bool
    trials: int
    tasks: list[str]
    reference: str  # first arm; deltas are relative to it
    arms: list[ArmSummary]
    per_model: list[ModelStats]
    router_table: list[RouterRow]


def _arm(rep: BenchmarkReport, cfg: BenchConfig) -> ArmSummary:
    from .metrics import percentile

    minutes = [m for s in rep.models.values() for m in ([s.wall_minutes_p50] if s.wall_minutes_p50 is not None else [])]
    return ArmSummary(
        config=cfg.id, config_hash=cfg.config_hash(), report_id=rep.report_id, pins=cfg.model_labels(),
        verified_success_rate=rep.kpis.verified_success_rate, pass_at_1=rep.kpis.pass_at_1, pass_hat_3=rep.kpis.pass_hat_3,
        cost_usd=float(rep.metadata.cost.get("usd", 0.0)), cost_per_verified_usd=rep.kpis.cost_per_verified_task_usd,
        wall_minutes_p50=rnd(percentile(minutes, 50), 2) if minutes else None,
        wall_minutes_p95=max((s.wall_minutes_p95 for s in rep.models.values() if s.wall_minutes_p95 is not None), default=None),
        per_category={c: a.verified_success_rate for c, a in rep.per_category.items()})


def comparison_from_reports(reports: Sequence[tuple[BenchConfig, BenchmarkReport]],
                            clock: Callable[[], datetime] = lambda: datetime.now(UTC)) -> ModelComparison:
    """Side-by-side view of already-run arms (e.g. the latest stored report of each config)."""
    if not reports:
        raise ValueError("no arms to compare")
    arms = [_arm(r, c) for c, r in reports]
    ref = arms[0]

    def d(a: float | None, b: float | None) -> float | None:
        return None if a is None or b is None else rnd(a - b)

    for a in arms:
        a.delta_vs_reference = {"verified_success_rate": d(a.verified_success_rate, ref.verified_success_rate),
                                "pass_at_1": d(a.pass_at_1, ref.pass_at_1),
                                "cost_per_verified_usd": d(a.cost_per_verified_usd, ref.cost_per_verified_usd)}
    per_model: list[ModelStats] = []
    rows: list[RouterRow] = []
    for cfg, rep in reports:
        for label, st in rep.models.items():
            per_model.append(st.model_copy(update={"model": label if label != "unknown" else f"{cfg.id}:unknown"}))
        roles = cfg.models or {}
        pins = {r: p.label() for r, p in roles.items()} or {"developer": "router"}
        for role, pin in sorted(pins.items()):
            for cat, agg in sorted(rep.per_category.items()):
                trials = sum(t.trials for t in rep.per_task if t.category == cat)
                cost = sum(t.cost_usd for t in rep.per_task if t.category == cat)
                verified = sum(t.verified for t in rep.per_task if t.category == cat)
                rows.append(RouterRow(role=role, pin=pin, category=cat, trials=trials,
                                      success_rate=agg.verified_success_rate,
                                      cost_per_verified_usd=rnd(cost / verified) if verified else None,
                                      wall_minutes_p50=_arm(rep, cfg).wall_minutes_p50))
    first = reports[0][1]
    return ModelComparison(
        comparison_id=f"cmp_{uuid.uuid4().hex[:16]}", generated_at=clock().isoformat(),
        simulated=any(r.metadata.simulated for _, r in reports), trials=first.metadata.trials,
        tasks=sorted(first.metadata.task_versions), reference=ref.config, arms=arms, per_model=per_model,
        router_table=rows)


def compare_models(runner: TaskRunner, configs: Sequence[BenchConfig], tasks: Sequence[BenchmarkTask], trials: int = 3,
                   revision: str | None = None, on_report: Callable[[BenchmarkReport], None] | None = None
                   ) -> tuple[ModelComparison, list[BenchmarkReport]]:
    """Run every arm on the same tasks (paired seeds) and compare. `on_report` stores each arm's report."""
    if len(configs) < 2:
        raise ValueError("a comparison needs at least two configurations")
    pairs: list[tuple[BenchConfig, BenchmarkReport]] = []
    for cfg in configs:
        rep = run_benchmark(runner, cfg, tasks, trials, revision=revision)
        if on_report is not None:
            on_report(rep)
        pairs.append((cfg, rep))
    return comparison_from_reports(pairs), [r for _, r in pairs]


def router_weights_payload(cmp: ModelComparison, min_trials: int = 3) -> dict[str, Any]:
    """Loop C `router_weights` candidate payload: per (role, category) the pins ranked by success, then cost.
    Refuses simulated comparisons (they must never steer real routing)."""
    if cmp.simulated:
        raise ValueError("simulated comparisons cannot produce router weights")
    table: dict[str, dict[str, list[dict[str, Any]]]] = {}
    for r in cmp.router_table:
        if r.trials < min_trials or r.success_rate is None:
            continue
        table.setdefault(r.role, {}).setdefault(r.category, []).append(
            {"pin": r.pin, "success_rate": r.success_rate, "cost_per_verified_usd": r.cost_per_verified_usd,
             "wall_minutes_p50": r.wall_minutes_p50, "trials": r.trials})
    for cats in table.values():
        for rows in cats.values():
            rows.sort(key=lambda x: (-x["success_rate"], x["cost_per_verified_usd"] if x["cost_per_verified_usd"]
                                     is not None else float("inf")))
    return {"schema": "router-weights@1", "comparison_id": cmp.comparison_id, "tasks": cmp.tasks,
            "trials": cmp.trials, "weights": table}


__all__ = ["ArmSummary", "ModelComparison", "RouterRow", "compare_models", "comparison_from_reports",
           "router_weights_payload"]
