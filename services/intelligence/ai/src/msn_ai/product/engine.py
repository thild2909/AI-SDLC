# mypy: disable-error-code="import-untyped", allow-subclassing-any
"""ProductIntelligence: rule twins + DSPy programs with validated outputs and deterministic fallback.

When no DSPy LM is configured (llm_mode=fake / offline) every operation uses its rule twin. With an LM, the program
output is validated by code; any exception or invalid output falls back to the rule result (recorded in `source`).
"""
from __future__ import annotations

import json
import logging
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, TypeVar

import dspy

from msn_ai.core.vocabulary import AgentRole, RiskTier, SideEffect
from msn_ai.decision import AmbiguityThresholdInput, DecisionPlane, JudgmentRecord, RiskSignals, default_plane
from msn_ai.decision.points import RiskFlags

from .ambiguity import blend, rule_assessment
from .clarify import reconcile_questions, rule_questions, target_dimensions
from .models import (
    MAX_QUESTIONS_PER_ROUND,
    QA,
    VERIFICATION_METHODS,
    ClarifyQuestion,
    ClarifyResult,
    Dimension,
    DimensionScore,
    PlannedTask,
    ReplayResult,
    SpecDraft,
    WorkPlan,
)
from .planning import consensus, rule_plan, tier_budget
from .programs import AmbiguityProgram, ClarifyProgram, PlanProgram, ReplayProgram, SpecProgram
from .replay import rule_replay, score_replay, spec_without_acs, spec_without_behaviours
from .spec import merge_open_questions, min_proof, normalize_draft, rule_draft

log = logging.getLogger(__name__)
T = TypeVar("T")


def _qa_lines(answered: Sequence[QA]) -> list[str]:
    return [f"{qa.question or qa.question_id} => {qa.answer}" for qa in answered]


@dataclass
class ProductIntelligence:
    plane: DecisionPlane = field(default_factory=default_plane)
    lm: Any = None  # dspy.LM (prod: core.dspy_lm()); None ⇒ rule twins only
    fallbacks: list[str] = field(default_factory=list)  # last fallback reasons (observability/tests)

    def _program(self, name: str, fn: Callable[[], T]) -> T | None:
        if self.lm is None:
            return None
        try:
            with dspy.context(lm=self.lm):
                return fn()
        except Exception as exc:  # noqa: BLE001 - invalid/failed program output ⇒ rule twin
            log.warning("dspy program %s failed; using rule twin: %s", name, exc)
            self.fallbacks.append(f"{name}: {type(exc).__name__}: {exc}"[:300])
            return None

    # ------------------------------------------------------------------ risk
    def assess_risk(self, tenant_id: str, title: str, description: str = "", touched_paths: Sequence[str] = (),
                    human_override: RiskTier | None = None, override_by: str = "", flags: RiskFlags | None = None,
                    subject_id: str = "") -> JudgmentRecord[RiskTier]:
        signals = RiskSignals(
            title=title, description=description, touched_paths=tuple(touched_paths), flags=flags or RiskFlags(),
            human_override=(human_override, override_by or "user:unknown", "explicit human override")
            if human_override else None,
        )
        return self.plane.decide("risk_tier", signals, tenant_id, subject_kind="work_item_intake",
                                 subject_id=subject_id or title[:80])

    # ------------------------------------------------------------------ ambiguity / clarify
    def assess_ambiguity(self, request: str, answered: Sequence[QA] = ()) -> Any:
        rule = rule_assessment(request, answered)

        def run() -> Any:
            pred = AmbiguityProgram()(request=request, answered=_qa_lines(answered))
            dims = [DimensionScore(dimension=Dimension(d.dimension), clarity=d.clarity, rationale=d.rationale)
                    for d in pred.dimensions]
            return blend(rule, dims, answered)

        return self._program("ScoreAmbiguity", run) or rule

    def threshold(self, tenant_id: str, tier: RiskTier, request: str) -> float:
        rec: JudgmentRecord[float] = self.plane.decide("ambiguity_threshold", AmbiguityThresholdInput(risk_tier=tier, request_text=request),
                                tenant_id, subject_kind="clarify")
        return float(rec.decision)

    def clarify(self, tenant_id: str, request: str, answered: Sequence[QA] = (),
                tier: RiskTier | None = None) -> ClarifyResult:
        tier = tier or self.assess_risk(tenant_id, request).decision
        assessment = self.assess_ambiguity(request, answered)
        threshold = self.threshold(tenant_id, tier, request)
        ready = assessment.score <= threshold
        questions: list[ClarifyQuestion] = []
        if not ready:
            targets = target_dimensions(assessment, answered)[:MAX_QUESTIONS_PER_ROUND]

            def run() -> list[ClarifyQuestion]:
                pred = ClarifyProgram()(request=request, target_dimensions=[d.value for d in targets],
                                        answered=_qa_lines(answered), max_questions=MAX_QUESTIONS_PER_ROUND)
                model_qs: list[ClarifyQuestion] = []
                for q in pred.questions:
                    try:
                        model_qs.append(ClarifyQuestion(question_id=f"Q-{q.dimension}", text=q.text,
                                                        options=q.options, recommended=q.recommended,
                                                        dimension=Dimension(q.dimension), rationale=q.rationale))
                    except ValueError as exc:  # invalid question (no recommendation among options, ...) ⇒ dropped
                        self.fallbacks.append(f"ClarifyRequirement: dropped question: {exc}"[:300])
                return reconcile_questions(model_qs, request, assessment, answered, tier)

            questions = self._program("ClarifyRequirement", run) or rule_questions(request, assessment, answered, tier)
        return ClarifyResult(ambiguity=assessment, threshold=threshold, questions=questions, ready_for_spec=ready)

    # ------------------------------------------------------------------ spec
    def draft_spec(self, request: str, answered: Sequence[QA], tier: RiskTier) -> SpecDraft:
        def run() -> SpecDraft:
            pred = SpecProgram()(request=request, answered=_qa_lines(answered), risk_tier=tier.value,
                                 min_proof_level=min_proof(tier).value, allowed_methods=list(VERIFICATION_METHODS))
            spec = normalize_draft(pred.spec.model_dump(), tier)
            return merge_open_questions(spec, request, answered, tier)

        return self._program("DraftSpec", run) or rule_draft(request, answered, tier)

    # ------------------------------------------------------------------ plan
    def plan_work(self, spec: SpecDraft, tier: RiskTier, work_item_id: str) -> WorkPlan:
        ac_ids = [a.ac_id for a in spec.acceptance]

        def run() -> tuple[WorkPlan, list[str]]:
            prog = PlanProgram()
            pred = prog(spec=spec.model_dump_json(), risk_tier=tier.value, acceptance_ids=ac_ids,
                        roles=[r.value for r in AgentRole if r is not AgentRole.ORCHESTRATOR])
            tasks = [PlannedTask(id=t.id, role=AgentRole(t.role), title=t.title, depends_on=t.depends_on,
                                 side_effect_class=SideEffect(t.side_effect_class), acceptance_refs=t.acceptance_refs,
                                 ownership_paths=t.ownership_paths, output_contract=t.output_contract,
                                 budget=tier_budget(tier, AgentRole(t.role)))
                     for t in pred.tasks]
            plan = WorkPlan(tasks=tasks, risk_tier=tier)  # validates DAG
            notes: list[str] = []
            if tier in (RiskTier.T3, RiskTier.T4):
                crit = prog.critic(plan=plan.model_dump_json(), spec=spec.model_dump_json(), risk_tier=tier.value)
                notes = [f"model critic: {f}" for f in crit.findings] + [f"model pre-mortem: {p}"
                                                                          for p in crit.pre_mortem]
            return plan, notes

        proposed = self._program("PlanWork", run)
        if proposed is None:
            return consensus(rule_plan(spec, tier, work_item_id), spec, tier, work_item_id)
        plan, notes = proposed
        out = consensus(plan, spec, tier, work_item_id, planner_label="model planner")
        return out.model_copy(update={"consensus_notes": [*out.consensus_notes, *notes]})

    # ------------------------------------------------------------------ replay
    def replay_spec(self, spec: SpecDraft) -> ReplayResult:
        def run() -> ReplayResult:
            pred = ReplayProgram()(without_acs=spec_without_acs(spec), without_behaviours=spec_without_behaviours(spec))
            return score_replay(spec, list(pred.acceptance_checks), list(pred.behaviours), source="model")

        return self._program("ReplaySpec", run) or rule_replay(spec)


def plan_to_json(plan: WorkPlan) -> str:
    return json.dumps(plan.model_dump(mode="json"), sort_keys=True)
