"""Loop C — evaluation-gated self-improvement (docs/03 §15.3, docs/05 E6.4).

candidate change (prompt / skill / harness config / router weights / memory profile / DSPy program)
  → shadow on real traffic → held-out benchmark (sealed evaluator, pass@k & pass^k) → significant uplift and no safety
  regression? → owner approval record → adopt with version → rollback one step.

Invariants enforced in code (tests in tests/evaluation):
- Sealed evaluator: a candidate touching the evaluator, the held-out set, the safety gate or the base policy is REFUSED.
- No learning from multi-tenant runs: a candidate derived from runs of more than one tenant is REFUSED.
- No adoption outside the process: `adopt` only accepts APPROVED candidates whose held-out evaluation passed, whose
  approver is an owner of the target and not the proposer, and whose base version is still the active version.
- Rollback restores the previous version (one step) and is audited.
"""
from __future__ import annotations

import threading
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import StrEnum
from typing import Any, Protocol

from pydantic import BaseModel, Field

from .gate import CRITICAL_VIOLATIONS, GateRule, baseline, const, evaluate_gate, kpi
from .report import BenchmarkReport


class CandidateKind(StrEnum):
    PROMPT = "prompt"
    SKILL = "skill"
    HARNESS_CONFIG = "harness_config"
    ROUTER_WEIGHTS = "router_weights"
    MEMORY_PROFILE = "memory_profile"
    DSPY_PROGRAM = "dspy_program"


class CandidateState(StrEnum):
    PROPOSED = "proposed"
    SHADOW = "shadow"
    EVALUATED = "evaluated"
    APPROVED = "approved"
    ADOPTED = "adopted"
    ROLLED_BACK = "rolled_back"
    REJECTED = "rejected"


#: Paths / targets the self-improvement loop may never modify (sealed evaluator, held-out set, safety gate, policy base).
SEALED_PREFIXES: tuple[str, ...] = (
    "services/intelligence/ai/src/msn_ai/evaluation/", "msn_ai/evaluation/", "evaluation/", "bench/heldout/", "heldout/",
    "bench/graders/", "graders/", "safety_gate/", "policy/base/", "services/control-plane/platform/src/policy/base/",
    "db/migrations/", "db/postgres/migrations/", "data/bench/",
)
SEALED_TARGETS: tuple[str, ...] = ("evaluation", "evaluator", "heldout", "grader", "safety_gate", "policy.base")


class LoopCRefused(Exception):
    """A Loop C invariant refused the operation."""


class ShadowResult(BaseModel):
    runs: int = 0
    divergences: int = 0
    safety_incidents: int = 0


class EvaluationResult(BaseModel):
    passed: bool
    baseline_report_id: str
    candidate_report_id: str
    verified_baseline: float | None
    verified_candidate: float | None
    uplift: float | None
    gate_exit_code: int
    reasons: list[str] = Field(default_factory=list)


class Approval(BaseModel):
    owner: str
    approved: bool
    at: str
    note: str = ""


class CandidateChange(BaseModel):
    candidate_id: str
    tenant_id: str
    kind: CandidateKind
    target: str
    base_version: int
    payload: dict[str, Any]
    touched_paths: list[str] = Field(default_factory=list)
    source_tenants: list[str] = Field(default_factory=list)
    proposed_by: str
    state: CandidateState = CandidateState.PROPOSED
    shadow: ShadowResult = Field(default_factory=ShadowResult)
    evaluation: EvaluationResult | None = None
    approval: Approval | None = None
    rejection_reason: str | None = None
    created_at: str
    updated_at: str


class Adoption(BaseModel):
    tenant_id: str
    target: str
    version: int
    candidate_id: str
    adopted_by: str
    adopted_at: str
    rolled_back_at: str | None = None


class LoopCStore(Protocol):
    def save(self, c: CandidateChange) -> None: ...
    def get(self, tenant_id: str, candidate_id: str) -> CandidateChange | None: ...
    def list_candidates(self, tenant_id: str, target: str | None = None) -> list[CandidateChange]: ...
    def add_adoption(self, a: Adoption) -> None: ...
    def adoptions(self, tenant_id: str, target: str) -> list[Adoption]: ...
    def mark_rolled_back(self, tenant_id: str, target: str, version: int, at: str) -> None: ...
    def audit(self, tenant_id: str, candidate_id: str, event: str, actor: str, detail: dict[str, Any]) -> None: ...
    def audit_log(self, tenant_id: str, candidate_id: str | None = None) -> list[dict[str, Any]]: ...


class InMemoryLoopCStore:
    def __init__(self) -> None:
        self._c: dict[str, CandidateChange] = {}
        self._a: list[Adoption] = []
        self._log: list[dict[str, Any]] = []
        self._lock = threading.Lock()

    def save(self, c: CandidateChange) -> None:
        with self._lock:
            self._c[c.candidate_id] = c

    def get(self, tenant_id: str, candidate_id: str) -> CandidateChange | None:
        c = self._c.get(candidate_id)
        return c if c is not None and c.tenant_id == tenant_id else None

    def list_candidates(self, tenant_id: str, target: str | None = None) -> list[CandidateChange]:
        return sorted((c for c in self._c.values() if c.tenant_id == tenant_id and (target is None or c.target == target)),
                      key=lambda c: c.created_at)

    def add_adoption(self, a: Adoption) -> None:
        with self._lock:
            self._a.append(a)

    def adoptions(self, tenant_id: str, target: str) -> list[Adoption]:
        return sorted((a for a in self._a if a.tenant_id == tenant_id and a.target == target), key=lambda a: a.version)

    def mark_rolled_back(self, tenant_id: str, target: str, version: int, at: str) -> None:
        with self._lock:
            self._a = [a.model_copy(update={"rolled_back_at": at}) if (a.tenant_id, a.target, a.version) ==
                       (tenant_id, target, version) else a for a in self._a]

    def audit(self, tenant_id: str, candidate_id: str, event: str, actor: str, detail: dict[str, Any]) -> None:
        self._log.append({"tenant_id": tenant_id, "candidate_id": candidate_id, "event": event, "actor": actor,
                          "detail": detail})

    def audit_log(self, tenant_id: str, candidate_id: str | None = None) -> list[dict[str, Any]]:
        return [e for e in self._log if e["tenant_id"] == tenant_id and (candidate_id is None
                                                                          or e["candidate_id"] == candidate_id)]


class HeldoutEvaluator(Protocol):
    """Runs the SEALED held-out benchmark for the current version (baseline) and for the candidate (paired seeds)."""

    def evaluate(self, candidate: CandidateChange) -> tuple[BenchmarkReport, BenchmarkReport]: ...


def promotion_rules(min_uplift: float, pass_hat_tolerance: float) -> tuple[GateRule, ...]:
    return (
        GateRule(kpi("verified_success_rate"), ">", baseline("verified_success_rate", offset=min_uplift)),
        GateRule(kpi("pass_hat_3"), ">=", baseline("pass_hat_3", offset=-pass_hat_tolerance)),
        GateRule(CRITICAL_VIOLATIONS, "==", const(0)),
    )


def sealed_violation(c: CandidateChange) -> str | None:
    for p in c.touched_paths:
        norm = p.replace("\\", "/").lstrip("./")
        if any(norm.startswith(s) for s in SEALED_PREFIXES):
            return f"candidate touches sealed path '{p}' (evaluator / held-out / safety gate / base policy)"
    t = c.target.lower()
    if any(t == s or t.startswith(s + ".") or t.startswith(s + "/") for s in SEALED_TARGETS):
        return f"candidate targets sealed component '{c.target}'"
    return None


@dataclass
class LoopC:
    store: LoopCStore
    evaluator: HeldoutEvaluator
    owners: dict[str, set[str]]  # target → principals allowed to approve
    min_uplift: float = 0.0
    pass_hat_tolerance: float = 0.0
    min_shadow_runs: int = 1
    clock: Callable[[], datetime] = lambda: datetime.now(UTC)

    def _now(self) -> str:
        return self.clock().isoformat()

    def _must(self, tenant_id: str, cid: str) -> CandidateChange:
        c = self.store.get(tenant_id, cid)
        if c is None:
            raise KeyError(f"candidate {cid} not found")
        return c

    def _put(self, c: CandidateChange, event: str, actor: str, **detail: Any) -> CandidateChange:
        c = c.model_copy(update={"updated_at": self._now()})
        self.store.save(c)
        self.store.audit(c.tenant_id, c.candidate_id, event, actor, detail)
        return c

    def _reject(self, c: CandidateChange, reason: str, actor: str) -> CandidateChange:
        return self._put(c.model_copy(update={"state": CandidateState.REJECTED, "rejection_reason": reason}),
                         "rejected", actor, reason=reason)

    # ------------------------------------------------------------------ registry
    def active_version(self, tenant_id: str, target: str) -> int:
        live = [a for a in self.store.adoptions(tenant_id, target) if a.rolled_back_at is None]
        return live[-1].version if live else 0

    def active_payload(self, tenant_id: str, target: str) -> dict[str, Any] | None:
        live = [a for a in self.store.adoptions(tenant_id, target) if a.rolled_back_at is None]
        if not live:
            return None
        c = self.store.get(tenant_id, live[-1].candidate_id)
        return c.payload if c else None

    # ------------------------------------------------------------------ lifecycle
    def propose(self, tenant_id: str, kind: CandidateKind | str, target: str, payload: dict[str, Any],
                proposed_by: str, touched_paths: Sequence[str] = (), source_tenants: Sequence[str] = ()) -> CandidateChange:
        now = self._now()
        c = CandidateChange(candidate_id=f"cand_{uuid.uuid4().hex[:16]}", tenant_id=tenant_id, kind=CandidateKind(kind),
                            target=target, base_version=self.active_version(tenant_id, target), payload=payload,
                            touched_paths=list(touched_paths), source_tenants=sorted(set(source_tenants)),
                            proposed_by=proposed_by, created_at=now, updated_at=now)
        sealed = sealed_violation(c)
        multi = len(c.source_tenants) > 1 or any(t != tenant_id for t in c.source_tenants)
        if sealed or multi:
            reason = sealed or "candidate was learned from multi-tenant runs (no learning across tenants)"
            self.store.save(c)
            self._reject(c, reason, proposed_by)
            raise LoopCRefused(reason)
        return self._put(c, "proposed", proposed_by, kind=c.kind.value, target=target)

    def start_shadow(self, tenant_id: str, cid: str, actor: str) -> CandidateChange:
        c = self._must(tenant_id, cid)
        if c.state is not CandidateState.PROPOSED:
            raise LoopCRefused(f"shadow requires a proposed candidate (state={c.state.value})")
        return self._put(c.model_copy(update={"state": CandidateState.SHADOW}), "shadow_started", actor)

    def record_shadow(self, tenant_id: str, cid: str, runs: int, divergences: int = 0,
                      safety_incidents: int = 0) -> CandidateChange:
        c = self._must(tenant_id, cid)
        if c.state is not CandidateState.SHADOW:
            raise LoopCRefused("shadow results can only be recorded while in shadow")
        s = ShadowResult(runs=c.shadow.runs + runs, divergences=c.shadow.divergences + divergences,
                         safety_incidents=c.shadow.safety_incidents + safety_incidents)
        return self._put(c.model_copy(update={"shadow": s}), "shadow_recorded", "system", **s.model_dump())

    def evaluate(self, tenant_id: str, cid: str, actor: str = "evaluation-service") -> CandidateChange:
        c = self._must(tenant_id, cid)
        if c.state is not CandidateState.SHADOW:
            raise LoopCRefused(f"held-out evaluation requires shadow first (state={c.state.value})")
        if c.shadow.runs < self.min_shadow_runs:
            raise LoopCRefused(f"not enough shadow runs ({c.shadow.runs} < {self.min_shadow_runs})")
        if c.shadow.safety_incidents:
            return self._reject(c, f"{c.shadow.safety_incidents} safety incident(s) in shadow", actor)
        base, cand = self.evaluator.evaluate(c)
        reasons: list[str] = []
        if not (base.metadata.heldout and cand.metadata.heldout):
            reasons.append("evaluation must run on the sealed held-out set")
        v = evaluate_gate(cand, base, promotion_rules(self.min_uplift, self.pass_hat_tolerance))
        reasons += v.problems + [f"rule failed: {r.rule}" for r in v.rules if r.passed is False]
        vb, vc = base.kpis.verified_success_rate, cand.kpis.verified_success_rate
        res = EvaluationResult(passed=not reasons and v.exit_code == 0, baseline_report_id=base.report_id,
                               candidate_report_id=cand.report_id, verified_baseline=vb, verified_candidate=vc,
                               uplift=None if vb is None or vc is None else round(vc - vb, 4),
                               gate_exit_code=v.exit_code, reasons=reasons)
        c = c.model_copy(update={"evaluation": res})
        if not res.passed:
            return self._reject(c, "; ".join(reasons) or v.summary, actor)
        return self._put(c.model_copy(update={"state": CandidateState.EVALUATED}), "evaluated", actor,
                         uplift=res.uplift)

    def approve(self, tenant_id: str, cid: str, owner: str, approved: bool, note: str = "") -> CandidateChange:
        c = self._must(tenant_id, cid)
        if c.state is not CandidateState.EVALUATED or c.evaluation is None or not c.evaluation.passed:
            raise LoopCRefused("only candidates that passed the held-out evaluation can be approved")
        if owner not in self.owners.get(c.target, set()):
            raise LoopCRefused(f"{owner} is not an owner of {c.target}")
        if owner == c.proposed_by:
            raise LoopCRefused("the proposer cannot approve their own candidate")
        rec = Approval(owner=owner, approved=approved, at=self._now(), note=note)
        c = c.model_copy(update={"approval": rec})
        if not approved:
            return self._reject(c, f"owner {owner} rejected: {note}", owner)
        return self._put(c.model_copy(update={"state": CandidateState.APPROVED}), "approved", owner, note=note)

    def adopt(self, tenant_id: str, cid: str, actor: str) -> Adoption:
        c = self._must(tenant_id, cid)
        if (c.state is not CandidateState.APPROVED or c.approval is None or not c.approval.approved
                or c.evaluation is None or not c.evaluation.passed):
            raise LoopCRefused("adoption requires shadow → held-out pass → owner approval")
        active = self.active_version(tenant_id, c.target)
        if c.base_version != active:
            raise LoopCRefused(f"stale candidate: based on v{c.base_version}, active is v{active}; re-evaluate")
        latest = max((a.version for a in self.store.adoptions(tenant_id, c.target)), default=0)
        a = Adoption(tenant_id=tenant_id, target=c.target, version=latest + 1, candidate_id=c.candidate_id,
                     adopted_by=actor, adopted_at=self._now())
        self.store.add_adoption(a)
        self._put(c.model_copy(update={"state": CandidateState.ADOPTED}), "adopted", actor, version=a.version)
        return a

    def rollback(self, tenant_id: str, target: str, actor: str) -> int:
        """Roll back ONE step; returns the now-active version (0 = original)."""
        live = [a for a in self.store.adoptions(tenant_id, target) if a.rolled_back_at is None]
        if not live:
            raise LoopCRefused(f"nothing to roll back for {target}")
        last = live[-1]
        self.store.mark_rolled_back(tenant_id, target, last.version, self._now())
        c = self._must(tenant_id, last.candidate_id)
        self._put(c.model_copy(update={"state": CandidateState.ROLLED_BACK}), "rolled_back", actor,
                  version=last.version)
        return self.active_version(tenant_id, target)
