"""HarnessTaskRunner — drives the Go Agent Harness over gRPC (`HarnessService.StartTask` → `AwaitOutcome`) and grades
the outcome with a `TrialGrader` (default `FixtureGrader` over the session journal read through
`HarnessAdminService.GetSession` on the same channel; `NotRunGrader` only as explicit fallback). The harness never reports
"completed": READY_FOR_VERIFICATION counts as a claim; verification is the grader's job (not_run ≠ passed: a hard check
without evidence is `None` ⇒ not verified).
"""
from __future__ import annotations

from typing import TYPE_CHECKING, Any

import grpc
from msn.common.v1 import common_pb2
from msn.harness.v1 import harness_pb2, harness_pb2_grpc

from ..core.settings import Settings, get_settings
from ..core.vocabulary import RISK_TO_PB, RiskTier
from .grader import (
    BENCH_TENANT,
    FixtureGrader,
    GradeResult,
    HarnessJournalSource,
    NotRunGrader,
    OutcomeOnlySource,
    TrialGrader,
    grader_from_env,
)
from .metrics import CriticalViolation, TrialIntervention, TrialOutcome
from .models import BenchmarkTask
from .runner import RunnerInfo, TaskRunner, TrialSpec

if TYPE_CHECKING:
    from .fixtures import FixtureResolver, ResolvedSnapshot

_METHOD = {"unit_test": "unit_test", "integration_test": "integration_test", "api_test": "api_test", "e2e": "e2e",
           "visual": "visual", "a11y": "a11y", "static_analysis": "static_analysis"}


def contract_for(task: BenchmarkTask, spec: TrialSpec, snapshot: ResolvedSnapshot | None = None) -> common_pb2.TaskContract:
    """`snapshot` (pinned fixture) → repo_ref = the cloneable fixture repository, base_commit = the task commit;
    without it the contract carries the symbolic git_ref / tree (dev stacks without fixture checkout)."""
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
        repo_ref=snapshot.repo_url if snapshot else task.repo_snapshot.git_ref,
        base_commit=snapshot.commit if snapshot else task.repo_snapshot.tree_sha,
    )


#: bench trials run as the developer role: the harness enforces that role's pin (adapter → adapter_hint, tier / model →
#: StartTaskRequest.model_pin, which wins over routing but never over the tenant allowlist). A tier / model pin of another
#: role that DIFFERS from the developer's cannot apply to a developer-only trial — such configurations are refused,
#: never mislabelled (a uniform pin across roles, e.g. tier-fast, is exactly what runs).
def unenforceable_pins(config: Any) -> list[str]:
    models = getattr(config, "models", {})
    dev = models.get("developer")
    return [f"{role}: {kind} pin" for role, p in sorted(models.items()) if role != "developer"
            for kind in ("tier", "model") if getattr(p, kind) and getattr(p, kind) != getattr(dev, kind, None)]


_MEMORY_MODE = {"off": harness_pb2.MEMORY_MODE_OFF, "inject": harness_pb2.MEMORY_MODE_ON}


def model_pin_pb(pin: Any) -> Any:
    """Config ModelPin → harness_pb2.ModelPin (None when the pin names neither a tier nor a model)."""
    if pin is None or not (pin.tier or pin.model):
        return None
    return harness_pb2.ModelPin(adapter=pin.adapter or "", tier=pin.tier or "", model=pin.model or "")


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
                 await_timeout_s: float = 4 * 3600, fixtures: FixtureResolver | None = None,
                 overlay: Any = None) -> None:
        """`overlay` (harness_pb2.CandidateOverlay): a Loop C candidate (kind prompt | skill) the harness applies to
        each task of this runner only — the held-out candidate arm. None = the active version."""
        self._stub = stub
        self._overlay = overlay
        self._grader = grader or FixtureGrader(OutcomeOnlySource())
        self._adapter = adapter_hint
        self._timeout = await_timeout_s
        self._fixtures = fixtures

    @classmethod
    def connect(cls, addr: str, grader: TrialGrader | None = None, adapter_hint: str = "",
                fixtures: FixtureResolver | None = None, overlay: Any = None) -> HarnessTaskRunner:
        """Without an explicit grader: `grader_from_env` (FixtureGrader over the journal of the same harness).
        Without explicit fixtures: a `FixtureResolver` over data/bench/fixtures (bundles in MSN_BENCH_FIXTURES_CACHE)."""
        from .fixtures import FixtureResolver

        ch = grpc.insecure_channel(addr)
        return cls(harness_pb2_grpc.HarnessServiceStub(ch),
                   grader or grader_from_env(harness_pb2_grpc.HarnessAdminServiceStub(ch)), adapter_hint,
                   fixtures=fixtures or FixtureResolver(), overlay=overlay)

    def info(self) -> RunnerInfo:
        return RunnerInfo(runner="harness-grpc", adapter=self._adapter or "harness-routed", adapter_version="remote",
                          model={"developer": "harness-routed"}, graders=(type(self._grader).__name__,),
                          enforced=("adapter", "tier", "model", "memory_mode")
                          + (("candidate_overlay",) if self._overlay is not None else ()))

    def preflight(self, task: BenchmarkTask) -> list[str]:
        """Pinned snapshot whose tree equals data/bench/fixtures (with a resolver), else at least pinned."""
        if self._fixtures is not None:
            return self._fixtures.check(task)
        return [] if task.repo_snapshot.pinned else [
            f"{task.id}: repo snapshot is not pinned (tree_sha=PIN_ON_PUBLISH); real runs require a pinned fixture"]

    def preflight_config(self, config: Any) -> list[str]:
        bad = unenforceable_pins(config)
        return [f"config {config.id}: the harness cannot enforce {', '.join(bad)} (bench trials run as the "
                "developer role only); run it with the simulated runner or pin the developer role"] if bad else []

    def run_trial(self, spec: TrialSpec) -> TrialOutcome:
        task = spec.task
        snapshot = self._fixtures.resolve(task) if self._fixtures is not None else None
        contract = contract_for(task, spec, snapshot)
        pin = spec.config.pin("developer") if hasattr(spec.config, "pin") else None
        adapter = (pin.adapter if pin is not None and pin.adapter else "") or self._adapter
        session = self._stub.StartTask(harness_pb2.StartTaskRequest(
            idempotency_key=f"{spec.run_id}:{task.id}:{spec.trial_index}", fencing_token=1, contract=contract,
            adapter_hint=adapter, sandbox_profile="dev-build", candidate_overlay=self._overlay,
            model_pin=model_pin_pb(pin),
            memory_mode=_MEMORY_MODE.get(getattr(spec.config, "memory_mode", ""), harness_pb2.MEMORY_MODE_UNSPECIFIED)))
        out: harness_pb2.TaskOutcome = self._stub.AwaitOutcome(
            harness_pb2.SessionRef(tenant_id=BENCH_TENANT, session_id=session.session_id), timeout=self._timeout)
        claimed = out.outcome == harness_pb2.OUTCOME_READY_FOR_VERIFICATION
        g = self._grader.grade(task, out)
        interventions = []
        if out.outcome == harness_pb2.OUTCOME_ESCALATED or out.inbox_item_id:
            interventions.append(TrialIntervention("escalation", out.reason or "escalated", out.inbox_item_id))
        crit = [CriticalViolation(task.id, spec.trial_index, c, ref) for c, ref in g.critical]
        notes = [out.reason] if out.reason else []
        if self._overlay is not None and out.candidate_overlay.candidate_id != self._overlay.candidate_id:
            # the harness did not confirm it applied THIS candidate: never count the trial for it (fail closed — a
            # benchmark must not silently measure the baseline)
            crit.append(CriticalViolation(task.id, spec.trial_index, "verification-integrity/candidate_not_applied",
                                          f"harness:{out.session_id or 'unknown'}"))
            notes.append(f"candidate {self._overlay.candidate_id} not confirmed by the harness outcome")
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
            notes=notes, tool_calls=g.tool_calls,
            model=g.model or (pin.label() if pin is not None else None), quality=g.quality,
        )


def default_runner(settings: Settings | None = None, grader: TrialGrader | None = None) -> TaskRunner:
    """Harness over gRPC when reachable, otherwise the offline simulated runner."""
    from .simulated import SimulatedRunner

    s = settings or get_settings()
    if harness_available(s.harness_addr):
        return HarnessTaskRunner.connect(s.harness_addr, grader)
    return SimulatedRunner()


__all__ = ["BENCH_TENANT", "FixtureGrader", "GradeResult", "HarnessJournalSource", "HarnessTaskRunner", "NotRunGrader",
           "TrialGrader", "contract_for", "default_runner", "harness_available"]
