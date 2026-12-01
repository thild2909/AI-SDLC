"""gRPC EvaluationService (api/proto/msn/ai/v1/ai.proto). `register(server, deps)` mounts it.

RunBenchmark(config, task_ids, trials, revision, se_memory) runs the public catalog through the configured TaskRunner
(harness over gRPC when reachable, otherwise the simulated runner), stores the report, and applies the promotion gate
against the latest stored report of the same configuration. `kpis` carries the KPI values plus `gate_exit_code` /
`gate_summary`; `report_ref` points to evaluation.benchmark_reports.
"""
from __future__ import annotations

import json
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any, NoReturn

import grpc
from google.protobuf import json_format, struct_pb2
from msn.ai.v1 import ai_pb2, ai_pb2_grpc

from .catalog.configs import CONFIGS
from .gate import NIGHTLY_RULES, GateRule, evaluate_gate
from .harness_runner import default_runner
from .runner import RunnerRefused, SeMemoryRunner, TaskRunner, run_benchmark, select_scenarios, select_tasks
from .store import InMemoryReportStore, PgReportStore, ReportStore

SERVICE_NAME = "msn.ai.v1.EvaluationService"
PLATFORM_TENANT = "platform"


def _abort(ctx: grpc.ServicerContext, code: grpc.StatusCode, msg: str) -> NoReturn:
    ctx.abort(code, msg)
    raise AssertionError("unreachable")


@dataclass
class EvaluationDeps:
    runner: TaskRunner
    reports: ReportStore = field(default_factory=InMemoryReportStore)
    se_runner: SeMemoryRunner | None = None
    tenant_id: str = PLATFORM_TENANT
    rules: tuple[GateRule, ...] = NIGHTLY_RULES

    @classmethod
    def from_settings(cls) -> EvaluationDeps:
        return cls(runner=default_runner(), reports=PgReportStore())


class EvaluationServicer(ai_pb2_grpc.EvaluationServiceServicer):  # type: ignore[misc]
    def __init__(self, deps: EvaluationDeps) -> None:
        self.d = deps

    def RunBenchmark(self, request: ai_pb2.BenchmarkRequest, context: grpc.ServicerContext) -> ai_pb2.BenchmarkReport:
        cfg = CONFIGS.get(request.config or "full")
        if cfg is None:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, f"unknown config '{request.config}' ({', '.join(CONFIGS)})")
        try:
            tasks = select_tasks(list(request.task_ids))
        except KeyError as exc:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, str(exc))
        if request.trials < 0:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "trials must be ≥ 1")
        # Gate baseline: a real (non-simulated) run only — simulated scores must never anchor the promotion gate.
        baseline = self.d.reports.latest(self.d.tenant_id, cfg.id, heldout=False, simulated=False)
        try:
            rep = run_benchmark(self.d.runner, cfg, tasks, request.trials or 3,
                                scenarios=select_scenarios(None) if request.se_memory else (),
                                se_runner=self.d.se_runner, revision=request.revision or None)
        except RunnerRefused as exc:
            _abort(context, grpc.StatusCode.FAILED_PRECONDITION, str(exc))
        verdict = evaluate_gate(rep, baseline, self.d.rules, skip_baseline_rules=baseline is None)
        self.d.reports.save(self.d.tenant_id, rep, verdict.exit_code)
        k: dict[str, Any] = json.loads(rep.kpis.model_dump_json())
        k.update({"gate_exit_code": verdict.exit_code, "gate_summary": verdict.summary,
                  "gate_problems": verdict.problems, "simulated": rep.metadata.simulated,
                  "critical_violations": len(rep.critical_violations)})
        s = struct_pb2.Struct()
        json_format.ParseDict(k, s)
        return ai_pb2.BenchmarkReport(report_id=rep.report_id, kpis=s,
                                      report_ref=f"evaluation.benchmark_reports/{rep.report_id}")


def register(server: grpc.Server, deps: Any) -> Iterable[str]:
    """Mount EvaluationService. `deps`: EvaluationDeps, an object exposing `.evaluation`, or None (from settings)."""
    ed = deps if isinstance(deps, EvaluationDeps) else getattr(deps, "evaluation", None) or EvaluationDeps.from_settings()
    ai_pb2_grpc.add_EvaluationServiceServicer_to_server(EvaluationServicer(ed), server)
    return [SERVICE_NAME]
