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


class BenchmarkReport(BaseModel):
    report_id: str
    metadata: RunMetadata
    kpis: Kpis
    per_task: list[TaskAggregate]
    per_category: dict[str, CategoryAggregate] = Field(default_factory=dict)
    se_memory: dict[str, SeMemoryResult] = Field(default_factory=dict)
    critical_violations: list[CriticalViolationModel] = Field(default_factory=list)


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
