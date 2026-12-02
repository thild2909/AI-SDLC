"""gRPC EvaluationService (api/proto/msn/ai/v1/ai.proto). `register(server, deps)` mounts it.

RunBenchmark(config, task_ids, trials, revision, se_memory) runs the public catalog through the configured TaskRunner
(harness over gRPC when reachable, otherwise the simulated runner), stores the report, and applies the promotion gate
against the latest stored report of the same configuration. `kpis` carries the KPI values plus `gate_exit_code` /
`gate_summary`; `report_ref` points to evaluation.benchmark_reports. `memory_ablation` adds the paired memory-off arm
(report.learning = memory on/off uplift).

Read API: ListBenchmarkReports / GetBenchmarkReport over the stored reports; CompareModels = per-model success / cost /
latency of several configurations (latest stored report of each, or run=true) + the Loop C router_weights payload.

SE-Memory: `register` builds `se_runner` from the process MemoryManager (`deps.memory_manager`) through
`se_memory.se_runner_from_env` (MSN_BENCH_SE_MEMORY=isolated|shared|off), so the nightly rules on M07 / M12 are decidable.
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
    def from_settings(cls, memory_manager: Any = None) -> EvaluationDeps:
        from .se_memory import se_runner_from_env

        return cls(runner=default_runner(), reports=PgReportStore(), se_runner=se_runner_from_env(memory_manager))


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
                                se_runner=self.d.se_runner, revision=request.revision or None,
                                memory_ablation=request.memory_ablation)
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

    # ------------------------------------------------------------------------------------------------ read API
    def ListBenchmarkReports(self, request: Any, context: grpc.ServicerContext) -> Any:
        lister = getattr(self.d.reports, "list", None)
        if lister is None:
            _abort(context, grpc.StatusCode.UNIMPLEMENTED, "report store has no listing")
        rows = lister(self.d.tenant_id, request.config or None, None if request.include_simulated else False,
                      request.limit or 50)
        return ai_pb2.ListBenchmarkReportsResponse(reports=[ai_pb2.BenchmarkReportSummary(
            report_id=r.report.report_id, config=r.report.metadata.config, revision=r.report.metadata.revision or "",
            heldout=r.report.metadata.heldout, simulated=r.report.metadata.simulated, has_gate=r.gate_exit_code is not None,
            gate_exit_code=r.gate_exit_code if r.gate_exit_code is not None else 0, created_at=r.created_at,
            kpis=_struct(json.loads(r.report.kpis.model_dump_json())),
            learning=_struct(json.loads(r.report.learning.model_dump_json())) if r.report.learning else None)
            for r in rows])

    def GetBenchmarkReport(self, request: Any, context: grpc.ServicerContext) -> Any:
        rep = self.d.reports.get(self.d.tenant_id, request.report_id)
        if rep is None:
            _abort(context, grpc.StatusCode.NOT_FOUND, f"report {request.report_id} not found")
        gate = getattr(self.d.reports, "gate_exit_code", lambda *_: None)(self.d.tenant_id, request.report_id)
        return ai_pb2.BenchmarkReportDocument(report_id=rep.report_id, report=_struct(json.loads(rep.model_dump_json())),
                                              has_gate=gate is not None, gate_exit_code=gate or 0)

    def CompareModels(self, request: Any, context: grpc.ServicerContext) -> Any:
        from .compare import compare_models, comparison_from_reports, router_weights_payload

        ids = list(request.configs)
        unknown = [c for c in ids if c not in CONFIGS]
        if len(ids) < 2 or unknown:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, f"need >= 2 known configs (unknown: {unknown})")
        cfgs = [CONFIGS[c] for c in ids]
        if request.run:
            try:
                cmp, _ = compare_models(self.d.runner, cfgs, select_tasks(list(request.task_ids)), request.trials or 3,
                                        on_report=lambda r: self.d.reports.save(self.d.tenant_id, r))
            except (RunnerRefused, KeyError) as exc:
                _abort(context, grpc.StatusCode.FAILED_PRECONDITION, str(exc))
        else:
            pairs = []
            for c in cfgs:
                rep = self.d.reports.latest(self.d.tenant_id, c.id, heldout=False)
                if rep is None:
                    _abort(context, grpc.StatusCode.NOT_FOUND, f"no stored report for config {c.id}")
                pairs.append((c, rep))
            cmp = comparison_from_reports(pairs)
        try:
            weights = _struct(router_weights_payload(cmp))
        except ValueError:
            weights = None  # simulated comparisons never steer routing
        return ai_pb2.ModelComparisonDocument(comparison=_struct(json.loads(cmp.model_dump_json())), router_weights=weights)


def _struct(d: dict[str, Any]) -> struct_pb2.Struct:
    s = struct_pb2.Struct()
    json_format.ParseDict(d, s)
    return s


def register(server: grpc.Server, deps: Any) -> Iterable[str]:
    """Mount EvaluationService. `deps`: EvaluationDeps, an object exposing `.evaluation`, or None (from settings)."""
    ed = deps if isinstance(deps, EvaluationDeps) else getattr(deps, "evaluation", None) or EvaluationDeps.from_settings(
        memory_manager=getattr(deps, "memory_manager", None))
    ai_pb2_grpc.add_EvaluationServiceServicer_to_server(EvaluationServicer(ed), server)
    return [SERVICE_NAME]
