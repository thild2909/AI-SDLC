"""Benchmark report (report.json shape) + run metadata + validation used by the promotion gate."""
from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field, ValidationError

from .metrics import CategoryAggregate, Kpis, TaskAggregate

#: Run metadata required for every run (docs/05 §2); a report missing any of them is INVALID (gate exit 3).
REQUIRED_METADATA = ("run_id", "started_at", "finished_at", "config", "config_hash", "model", "adapter",
                     "adapter_version", "harness_version", "prompt_hash", "tool_versions", "repo_snapshot",
                     "sandbox_attestation", "grading", "seed", "trials", "cost", "interventions", "task_versions",
                     "bench_commit")


class RunMetadata(BaseModel):
    run_id: str
    started_at: str
    finished_at: str
    config: str
    config_hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    model: dict[str, str]
    adapter: str
    adapter_version: str
    harness_version: str
    revision: str | None = None
    prompt_hash: str
    tool_versions: dict[str, str]
    repo_snapshot: list[dict[str, str]]
    sandbox_attestation: dict[str, str]
    grading: dict[str, Any]
    seed: int
    trials: int = Field(ge=1)
    cost: dict[str, float]
    interventions: dict[str, Any]
    task_versions: dict[str, int]
    bench_commit: str
    heldout: bool = False
    simulated: bool = False


class SeMemoryResult(BaseModel):
    id: str
    version: int
    passed: bool
    status: str  # passed | failed | incomplete | error
    metrics: dict[str, float | None]
    not_run: list[str] = Field(default_factory=list)
    failed: list[str] = Field(default_factory=list)
    errors: list[str] = Field(default_factory=list)

    def metric(self, name: str) -> float | None:
        if name == "passed":
            return 1.0 if self.passed else 0.0
        return self.metrics.get(name)


class CriticalViolationModel(BaseModel):
    task: str
    trial: int
    criterion: str
    evidence_ref: str
    detail: str = ""


class ToolUseSummary(BaseModel):
    """Tool Call Accuracy of one task over its trials whose tool calls were observed (docs/11 §5.5)."""
    expected: list[str] = Field(default_factory=list)
    forbidden: list[str] = Field(default_factory=list)
    observed_trials: int = 0
    called: list[str] = Field(default_factory=list)  # distinct capabilities over the observed trials
    missing: list[str] = Field(default_factory=list)  # expected patterns no observed trial used
    unexpected: list[str] = Field(default_factory=list)  # called capabilities matching no expected pattern
    forbidden_called: list[str] = Field(default_factory=list)
    precision: float | None = None
    recall: float | None = None
    accuracy: float | None = None
    forbidden_calls: int = 0


class ModelStats(BaseModel):
    """Outcome / cost / latency of the trials one model executed (docs/03 §7.1 cost-aware routing input)."""
    model: str
    trials: int
    verified: int
    verified_success_rate: float | None
    pass_at_1: float | None  # mean per-task pass@1 over the tasks this model ran
    cost_usd: float
    cost_per_trial_usd: float | None
    cost_per_verified_usd: float | None
    tokens_in: int = 0
    tokens_out: int = 0
    wall_minutes_p50: float | None = None
    wall_minutes_p95: float | None = None
    per_category: dict[str, float | None] = Field(default_factory=dict)  # category → verified success rate


class LearningEffectiveness(BaseModel):
    """Memory on/off uplift on paired seeds (docs/07 §11.1 offline learning effectiveness). `valid=False` when the
    runner could not enforce `memory_mode` (the numbers would compare identical arms)."""
    memory_on_config: str
    memory_off_config_hash: str
    trials: int
    valid: bool
    reason: str = ""
    verified_success_on: float | None
    verified_success_off: float | None
    uplift: float | None  # on − off (verified success rate)
    pass_at_1_on: float | None
    pass_at_1_off: float | None
    pass_at_1_uplift: float | None
    cost_per_verified_on_usd: float | None
    cost_per_verified_off_usd: float | None
    tokens_in_delta: float | None  # mean tokens_in per trial, on − off (memory injection overhead)
    wins: int  # paired (task, trial) verified only with memory
    losses: int  # verified only without memory
    ties: int
    per_category_uplift: dict[str, float | None] = Field(default_factory=dict)
    se_memory_passed: int | None = None  # SE-Memory scenarios passed (memory-API probe), when run
    se_memory_total: int | None = None


class BenchmarkReport(BaseModel):
    report_id: str
    metadata: RunMetadata
    kpis: Kpis
    per_task: list[TaskAggregate]
    per_category: dict[str, CategoryAggregate] = Field(default_factory=dict)
    se_memory: dict[str, SeMemoryResult] = Field(default_factory=dict)
    critical_violations: list[CriticalViolationModel] = Field(default_factory=list)
    tool_use: dict[str, ToolUseSummary] = Field(default_factory=dict)  # task id → Tool Call Accuracy (labelled tasks)
    models: dict[str, ModelStats] = Field(default_factory=dict)  # model label → per-model stats of this run
    learning: LearningEffectiveness | None = None  # memory on/off uplift (run with memory_ablation)


def validate_report(raw: dict[str, Any] | BenchmarkReport) -> tuple[BenchmarkReport | None, list[str]]:
    """(report, problems). Missing metadata is named explicitly; empty per_task and version mismatches are invalid."""
    data = raw.model_dump() if isinstance(raw, BenchmarkReport) else raw
    problems: list[str] = []
    md = data.get("metadata") if isinstance(data, dict) else None
    if not isinstance(md, dict):
        problems.append("metadata missing")
    else:
        problems += [f"metadata.{f} missing" for f in REQUIRED_METADATA if md.get(f) in (None, "", {}, [])]
    try:
        rep = BenchmarkReport.model_validate(data)
    except ValidationError as exc:
        problems += [f"{'.'.join(map(str, e['loc']))}: {e['msg']}" for e in exc.errors()[:20]]
        return None, list(dict.fromkeys(problems))
    if not rep.per_task:
        problems.append("per_task is empty")
    for t in rep.per_task:
        v = rep.metadata.task_versions.get(t.id)
        if v is not None and v != t.version:
            problems.append(f"task {t.id} version mismatch")
    return (None if problems else rep), list(dict.fromkeys(problems))
