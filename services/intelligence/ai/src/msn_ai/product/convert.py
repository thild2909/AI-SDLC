# mypy: disable-error-code="import-untyped", allow-subclassing-any
"""proto (msn.ai.v1 / msn.common.v1) ⇄ domain model conversion for Product Intelligence."""
from __future__ import annotations

from collections.abc import Iterable

from msn.ai.v1 import ai_pb2
from msn.common.v1 import common_pb2

from msn_ai.core.vocabulary import (
    PROOF_FROM_PB,
    PROOF_TO_PB,
    RISK_FROM_PB,
    ROLE_FROM_PB,
    ROLE_TO_PB,
    SE_FROM_PB,
    SE_TO_PB,
    AgentRole,
    RiskTier,
    SideEffect,
)
from msn_ai.decision.profiles import TIER_PROFILES

from .models import (
    QA,
    AcceptanceCriterion,
    Behaviour,
    ClarifyQuestion,
    OpenQuestion,
    PlannedTask,
    Requirement,
    SpecDraft,
    TaskBudget,
    WorkPlan,
)
from .spec import ensure_reaches

TIER_NOTE = "risk_tier="


def tier_from_pb(value: int) -> RiskTier | None:
    return RISK_FROM_PB.get(value)


def qa_from_pb(items: Iterable[ai_pb2.QA]) -> list[QA]:
    return [QA(question_id=q.question_id, question=q.question, answer=q.answer) for q in items]


def question_to_pb(q: ClarifyQuestion) -> ai_pb2.Question:
    return ai_pb2.Question(question_id=q.question_id, text=q.text, options=list(q.options), recommended=q.recommended,
                           dimension=q.dimension.value, blocking=q.blocking, rationale=q.rationale)


def open_question_to_pb(q: OpenQuestion) -> ai_pb2.Question:
    return ai_pb2.Question(question_id=q.id, text=q.text, options=list(q.options), recommended=q.recommended,
                           dimension=q.dimension.value if q.dimension else "", blocking=q.blocking)


def ac_to_pb(a: AcceptanceCriterion) -> common_pb2.AcceptanceCriterion:
    return common_pb2.AcceptanceCriterion(ac_id=a.ac_id, statement=a.statement, given=a.given, when=a.when,
                                          then=a.then, verification_methods=list(a.verification_methods),
                                          min_proof_level=PROOF_TO_PB[a.min_proof_level])


def ac_from_pb(a: common_pb2.AcceptanceCriterion, tier: RiskTier) -> AcceptanceCriterion:
    level = PROOF_FROM_PB.get(a.min_proof_level) or TIER_PROFILES[tier].min_proof_level
    return AcceptanceCriterion(ac_id=a.ac_id, statement=a.statement, given=a.given or "-", when=a.when or "-",
                               then=a.then or a.statement,
                               verification_methods=ensure_reaches(list(a.verification_methods), level),  # type: ignore[arg-type]
                               min_proof_level=level)


def spec_to_pb(s: SpecDraft) -> ai_pb2.SpecDraft:
    return ai_pb2.SpecDraft(goal=s.goal, non_goals=s.non_goals, behaviors_ears=[b.ears for b in s.behaviours],
                            rules=s.rules, acceptance=[ac_to_pb(a) for a in s.acceptance],
                            open_questions=[open_question_to_pb(q) for q in s.open_questions],
                            constraints=s.constraints,
                            requirements=[ai_pb2.Requirement(id=r.id, kind=r.kind, text=r.text, priority=r.priority,
                                                             acceptance_refs=r.acceptance_refs, source=r.source)
                                          for r in s.requirements])


def spec_from_pb(s: ai_pb2.SpecDraft, tier: RiskTier = RiskTier.T1) -> tuple[SpecDraft, list[str]]:
    """Returns the spec and notes about dropped (non-EARS) behaviours. Raises ValueError when invalid."""
    notes: list[str] = []
    behaviours: list[Behaviour] = []
    for text in s.behaviors_ears:
        try:
            behaviours.append(Behaviour(id=f"BHV-{len(behaviours) + 1}", ears=text))
        except ValueError:
            notes.append(f"behaviour is not EARS and was ignored: {text[:80]}")
    oqs = [OpenQuestion(id=f"OQ-{i}", text=q.text, blocking=q.blocking, options=list(q.options),
                        recommended=q.recommended) for i, q in enumerate(s.open_questions, start=1)]
    spec = SpecDraft(goal=s.goal, non_goals=list(s.non_goals), behaviours=behaviours, rules=list(s.rules),
                     acceptance=[ac_from_pb(a, tier) for a in s.acceptance], open_questions=oqs,
                     constraints=list(s.constraints),
                     requirements=[Requirement(id=r.id, kind=r.kind, text=r.text, priority=r.priority,  # type: ignore[arg-type]
                                               acceptance_refs=list(r.acceptance_refs), source=r.source)
                                   for r in s.requirements if r.kind in ("business", "functional", "non_functional") and r.text])
    return spec, notes


def budget_to_pb(b: TaskBudget) -> common_pb2.Budget:
    return common_pb2.Budget(tokens=b.tokens, usd=b.usd, wall_clock_sec=b.wall_clock_sec, tool_calls=b.tool_calls,
                             repair_loops=b.repair_loops)


def plan_to_pb(p: WorkPlan) -> ai_pb2.WorkPlan:
    notes = list(p.consensus_notes)
    if not any(n.startswith(TIER_NOTE) for n in notes):
        notes.insert(0, f"{TIER_NOTE}{p.risk_tier.value}")
    return ai_pb2.WorkPlan(
        tasks=[ai_pb2.PlannedTask(id=t.id, role=ROLE_TO_PB[t.role], title=t.title, depends_on=t.depends_on,
                                  side_effect_class=SE_TO_PB[t.side_effect_class], acceptance_refs=t.acceptance_refs,
                                  ownership_paths=t.ownership_paths, output_contract=t.output_contract,
                                  description=t.description, budget=budget_to_pb(t.budget)) for t in p.tasks],
        consensus_required=p.consensus_required, consensus_notes=notes, plan_hash=p.plan_hash or p.compute_hash(),
    )


def plan_tier_from_pb(p: ai_pb2.WorkPlan) -> RiskTier:
    """WorkPlan has no tier field (contract gap): PlanWork embeds `risk_tier=Tn` as the first consensus note."""
    for n in p.consensus_notes:
        if n.startswith(TIER_NOTE):
            try:
                return RiskTier(n[len(TIER_NOTE):].strip())
            except ValueError:
                break
    if p.consensus_required:
        return RiskTier.T3
    roles = {ROLE_FROM_PB.get(t.role) for t in p.tasks}
    return RiskTier.T2 if AgentRole.QA in roles or AgentRole.REVIEWER in roles else RiskTier.T1


def plan_from_pb(p: ai_pb2.WorkPlan) -> WorkPlan:
    tier = plan_tier_from_pb(p)
    tasks = [PlannedTask(
        id=t.id, role=ROLE_FROM_PB.get(t.role, AgentRole.DEVELOPER), title=t.title or t.id,
        depends_on=list(t.depends_on), side_effect_class=SE_FROM_PB.get(t.side_effect_class, SideEffect.SE1),
        acceptance_refs=list(t.acceptance_refs), ownership_paths=list(t.ownership_paths),
        output_contract=t.output_contract, description=t.description,
        budget=TaskBudget(tokens=t.budget.tokens, usd=t.budget.usd, wall_clock_sec=t.budget.wall_clock_sec,
                          tool_calls=t.budget.tool_calls, repair_loops=t.budget.repair_loops),
    ) for t in p.tasks]
    plan = WorkPlan(tasks=tasks, risk_tier=tier, consensus_required=p.consensus_required,
                    consensus_notes=list(p.consensus_notes))
    from .planning import apply_ordering_notes  # `priority=` / `critical_path=` notes (proto has no ordering fields)
    plan = apply_ordering_notes(plan, list(p.consensus_notes))
    return plan.model_copy(update={"plan_hash": p.plan_hash or plan.compute_hash()})
