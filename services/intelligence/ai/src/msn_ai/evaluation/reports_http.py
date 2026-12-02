"""Benchmark report read API (AI HTTP API; mounted by `http_api.create_app` via `mount_evaluation_reports`).

    GET /v1/evaluation/reports?config=&limit=50&include_simulated=false   newest first: summary + kpis + gate + learning
    GET /v1/evaluation/reports/{report_id}                                report.json (top level) + `gateExitCode`
    (aliases: GET /v1/benchmarks/reports, /v1/benchmarks/reports/{report_id} — console /learning/benchmarks)
    GET /v1/evaluation/model-comparison?configs=a,b[,c]                    per-model comparison of the latest stored
                                                                          report of each config (+ router_weights)

Benchmark reports are platform-wide (tenant 'platform' in evaluation.benchmark_reports); any authenticated principal
may read them, nothing here runs a benchmark (use the CLI / EvaluationService.RunBenchmark).
The store comes from `deps.extra["evaluation_reports"]` (tests) or `PgReportStore()`.
"""
from __future__ import annotations

import json
from typing import Any

PLATFORM_TENANT = "platform"


def _store(deps: Any) -> Any:
    extra = getattr(deps, "extra", None) or {}
    st = extra.get("evaluation_reports")
    if st is None:
        from .store import PgReportStore
        st = PgReportStore()
        if isinstance(extra, dict):
            extra["evaluation_reports"] = st
    return st


def report_summary(row: Any) -> dict[str, Any]:
    r = row.report
    md = r.metadata
    return {"reportId": r.report_id, "config": md.config, "revision": md.revision, "heldout": md.heldout,
            "simulated": md.simulated, "createdAt": row.created_at, "gateExitCode": row.gate_exit_code,
            "trials": md.trials, "tasks": len(md.task_versions), "costUsd": md.cost.get("usd"),
            "kpis": json.loads(r.kpis.model_dump_json()),
            "learning": json.loads(r.learning.model_dump_json()) if r.learning else None,
            "criticalViolations": len(r.critical_violations),
            "seMemory": {k: {"status": v.status, "passed": v.passed} for k, v in r.se_memory.items()}}


def mount_evaluation_reports(app: Any, deps: Any, auth: Any) -> None:
    from fastapi import Depends, HTTPException

    @app.get("/v1/benchmarks/reports")
    @app.get("/v1/evaluation/reports")
    def list_reports(config: str = "", limit: int = 50, include_simulated: bool = False,
                     p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008 - FastAPI dependency injection
        st = _store(deps)
        rows = st.list(PLATFORM_TENANT, config or None, None if include_simulated else False, max(1, min(limit, 200)))
        return {"items": [report_summary(r) for r in rows]}

    @app.get("/v1/benchmarks/reports/{report_id}")
    @app.get("/v1/evaluation/reports/{report_id}")
    def get_report(report_id: str, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        st = _store(deps)
        rep = st.get(PLATFORM_TENANT, report_id)
        if rep is None:
            raise HTTPException(404, "report not found")
        gate = getattr(st, "gate_exit_code", lambda *_: None)(PLATFORM_TENANT, report_id)
        return {**json.loads(rep.model_dump_json()), "gateExitCode": gate}  # the report.json itself + gate code

    @app.get("/v1/evaluation/model-comparison")
    def model_comparison(configs: str, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        from .catalog.configs import CONFIGS
        from .compare import comparison_from_reports, router_weights_payload

        ids = [c.strip() for c in configs.split(",") if c.strip()]
        unknown = [c for c in ids if c not in CONFIGS]
        if len(ids) < 2 or unknown:
            raise HTTPException(400, f"need >= 2 known configs (unknown: {unknown})")
        st = _store(deps)
        pairs = []
        for c in ids:
            rep = st.latest(PLATFORM_TENANT, c, heldout=False)
            if rep is None:
                raise HTTPException(404, f"no stored report for config {c}")
            pairs.append((CONFIGS[c], rep))
        cmp = comparison_from_reports(pairs)
        try:
            weights: dict[str, Any] | None = router_weights_payload(cmp)
        except ValueError:
            weights = None
        return {"comparison": json.loads(cmp.model_dump_json()), "routerWeights": weights}


__all__ = ["PLATFORM_TENANT", "mount_evaluation_reports", "report_summary"]
