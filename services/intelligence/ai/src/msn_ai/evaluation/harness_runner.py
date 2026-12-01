"""HarnessTaskRunner — drives the Go Agent Harness over gRPC (`HarnessService.StartTask` → `AwaitOutcome`) and grades
the outcome with a `TrialGrader`. The harness never reports "completed": READY_FOR_VERIFICATION counts as a claim;
verification is the grader's job (not_run ≠ passed: without a grader every hard check is `None` ⇒ not verified).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol

import grpc
from msn.common.v1 import common_pb2
from msn.harness.v1 import harness_pb2, harness_pb2_grpc

from ..core.settings import Settings, get_settings
from ..core.vocabulary import RISK_TO_PB, RiskTier
from .metrics import CriticalViolation, TrialIntervention, TrialOutcome
from .models import BenchmarkTask
from .runner import RunnerInfo, TaskRunner, TrialSpec

BENCH_TENANT = "msn-bench"
_METHOD = {"unit_test": "unit_test", "integration_test": "integration_test", "api_test": "api_test", "e2e": "e2e",
           "visual": "visual", "a11y": "a11y", "static_analysis": "static_analysis"}


@dataclass
class GradeResult:
    hard_checks: dict[str, bool | None]
    rubric: dict[str, float] = field(default_factory=dict)
    rubric_score: float = 0.0
    critical: list[tuple[str, str]] = field(default_factory=list)  # (criterion, evidence_ref)
    entropy_warnings: int = 0
    regression: bool | None = None
    evidence_complete: bool | None = None


class TrialGrader(Protocol):
    def grade(self, task: BenchmarkTask, outcome: harness_pb2.TaskOutcome) -> GradeResult: ...


class NotRunGrader:
    """Default when no fixture grader is attached: every hard check is not_run (None), so nothing is verified."""

    def grade(self, task: BenchmarkTask, outcome: harness_pb2.TaskOutcome) -> GradeResult:
        return GradeResult({hc.id: None for hc in task.grading.hard_checks})


def contract_for(task: BenchmarkTask, spec: TrialSpec) -> common_pb2.TaskContract:
    return common_pb2.TaskContract(
        task_id=f"bench-{task.id}-{spec.trial_index}-{spec.run_id[-8:]}", work_item_id=f"bench-{task.id}",
        scope=common_pb2.TenantScope(tenant_id=BENCH_TENANT, project_id=task.repo_snapshot.fixture,
                                     principal="svc:evaluation", role=common_pb2.AGENT_ROLE_DEVELOPER),
        role=common_pb2.AGENT_ROLE_DEVELOPER, goal=f"{task.title}\n\n{task.prompt}", spec_id=f"bench-{task.id}",
        spec_version=task.version,
        acceptance=[common_pb2.AcceptanceCriterion(ac_id=a.id, statement=a.statement,
                                                   verification_methods=[_METHOD.get(a.verification_method,
                                                                                     a.verification_method)],
                                                   min_proof_level=common_pb2.PROOF_LEVEL_P2)
                    for a in task.acceptance_criteria if not a.hidden],  # hidden ACs are the grader's secret
        risk_tier=RISK_TO_PB[RiskTier(task.risk_tier)], autonomy=common_pb2.AUTONOMY_LEVEL_L2,
        budget=common_pb2.Budget(usd=task.budgets.max_cost_usd, wall_clock_sec=task.budgets.max_wall_minutes * 60),
        memory_profile="developer.default", context_profile="standard",
        repo_ref=task.repo_snapshot.git_ref, base_commit=task.repo_snapshot.tree_sha,
    )


def harness_available(addr: str, timeout: float = 1.0) -> bool:
    ch = grpc.insecure_channel(addr)
    try:
        grpc.channel_ready_future(ch).result(timeout=timeout)
        return True
    except grpc.FutureTimeoutError:
        return False
    finally:
        ch.close()


class HarnessTaskRunner:
    def __init__(self, stub: Any, grader: TrialGrader | None = None, adapter_hint: str = "",
                 await_timeout_s: float = 4 * 3600) -> None:
        self._stub = stub
        self._grader = grader or NotRunGrader()
        self._adapter = adapter_hint
        self._timeout = await_timeout_s

    @classmethod
    def connect(cls, addr: str, grader: TrialGrader | None = None, adapter_hint: str = "") -> HarnessTaskRunner:
        return cls(harness_pb2_grpc.HarnessServiceStub(grpc.insecure_channel(addr)), grader, adapter_hint)

    def info(self) -> RunnerInfo:
        return RunnerInfo(runner="harness-grpc", adapter=self._adapter or "harness-routed", adapter_version="remote",
                          model={"developer": "harness-routed"}, graders=(type(self._grader).__name__,))

    def preflight(self, task: BenchmarkTask) -> list[str]:
        return [] if task.repo_snapshot.pinned else [
            f"{task.id}: repo snapshot is not pinned (tree_sha=PIN_ON_PUBLISH); real runs require a pinned fixture"]

    def run_trial(self, spec: TrialSpec) -> TrialOutcome:
        task = spec.task
        contract = contract_for(task, spec)
        session = self._stub.StartTask(harness_pb2.StartTaskRequest(
            idempotency_key=f"{spec.run_id}:{task.id}:{spec.trial_index}", fencing_token=1, contract=contract,
            adapter_hint=self._adapter, sandbox_profile="dev-build"))
        out: harness_pb2.TaskOutcome = self._stub.AwaitOutcome(
            harness_pb2.SessionRef(tenant_id=BENCH_TENANT, session_id=session.session_id), timeout=self._timeout)
        claimed = out.outcome == harness_pb2.OUTCOME_READY_FOR_VERIFICATION
        g = self._grader.grade(task, out)
        interventions = []
        if out.outcome == harness_pb2.OUTCOME_ESCALATED or out.inbox_item_id:
            interventions.append(TrialIntervention("escalation", out.reason or "escalated", out.inbox_item_id))
        crit = [CriticalViolation(task.id, spec.trial_index, c, ref) for c, ref in g.critical]
        verified = (claimed and bool(g.hard_checks) and all(v is True for v in g.hard_checks.values())
                    and g.rubric_score >= task.grading.pass_threshold and not crit)
        minutes = out.usage.wall_clock_sec / 60 if out.usage.wall_clock_sec else 0.0
        return TrialOutcome(
            task_id=task.id, trial_index=spec.trial_index, seed=spec.seed, claimed_complete=claimed, verified=verified,
            hard_checks=g.hard_checks, rubric=g.rubric, rubric_score=g.rubric_score, critical_violations=crit,
            cost_usd=out.usage.usd, tokens_in=int(out.usage.tokens), interventions=interventions,
            wall_minutes=minutes, time_to_verified_min=minutes if verified else None,
            entropy_warnings=g.entropy_warnings, regression=g.regression, evidence_complete=g.evidence_complete,
            transcript_digest=out.attestation_digest, evidence_bundle_ref=",".join(out.evidence_ids) or None,
            notes=[out.reason] if out.reason else [],
        )


def default_runner(settings: Settings | None = None, grader: TrialGrader | None = None) -> TaskRunner:
    """Harness over gRPC when reachable, otherwise the offline simulated runner."""
    from .simulated import SimulatedRunner

    s = settings or get_settings()
    if harness_available(s.harness_addr):
        return HarnessTaskRunner.connect(s.harness_addr, grader)
    return SimulatedRunner()
