# mypy: disable-error-code="import-untyped", allow-subclassing-any
"""ProductIntelligence: rule twins + DSPy programs with validated outputs and deterministic fallback.

When no DSPy LM is configured (llm_mode=fake / offline) every operation uses its rule twin. With an LM, the program
output is validated by code; any exception or invalid output falls back to the rule result (recorded in `source`).
"""
from __future__ import annotations

import contextvars
import json
import logging
from collections import deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, TypeVar

from msn_ai.core.safety import scan as safety_scan
from msn_ai.core.vocabulary import AgentRole, RiskTier, SideEffect, coerce_level, coerce_role
from msn_ai.decision import AmbiguityThresholdInput, DecisionPlane, JudgmentRecord, RiskSignals, default_plane
from msn_ai.decision.points import Intent, IntentInput, RiskFlags, kind_for

from . import decompose as decompose_mod
from . import incident as incident_mod
from .agent_run import AgentRunner, current_role_context
from .ambiguity import blend, rule_assessment
from .clarify import reconcile_questions, rule_questions, target_dimensions
from .decompose import DecomposeInput, Decomposition
from .discovery import DiscoveryResult, apply_discovery, assess, merge_model_brief, rule_brief
from .incident import IncidentAnalysis, IncidentInput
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
from .planning import (
    consensus,
    documentation_only,
    qa_after_builders,
    rule_plan,
    tier_budget,
    with_devops,
    without_replan_context,
)
from .programs import AmbiguityProgram, ClarifyProgram, DiscoveryProgram, PlanProgram, ReplayProgram, SpecProgram
from .replay import rule_replay, score_replay, spec_without_acs, spec_without_behaviours
from .requirements import apply_requirements
from .spec import merge_open_questions, min_proof, normalize_draft, rule_draft

log = logging.getLogger(__name__)
T = TypeVar("T")


#: Clarification "questions" that are really consistency findings of the previous draft (spec replay gaps,
#: blocking open questions fed back by the orchestrator): they go to the drafter as revision notes, not as answers.
_REVISION_MARKERS = ("cannot be reconstructed", "is not implied by any acceptance criterion", "not covered by",
                     "replay gap", "contradict")


def is_revision_note(qa: QA) -> bool:
    q = (qa.question or "").lower()
    return qa.question_id.startswith("g1-") or "replay_gap" in qa.question_id or any(m in q for m in _REVISION_MARKERS)


def _qa_lines(answered: Sequence[QA]) -> list[str]:
    return [f"{qa.question or qa.question_id} => {qa.answer}" for qa in answered if not is_revision_note(qa)]


def revision_notes(answered: Sequence[QA]) -> str:
    notes = list(dict.fromkeys(qa.question or qa.question_id for qa in answered if is_revision_note(qa)))[-30:]
    if not notes:
        return ""
    return ("\n\nRevision notes - consistency findings on your previous draft. Fix every one IN THE SPEC: each "
            "acceptance criterion must follow from a behaviour ('When ..., the system shall ...') or rule, and every "
            "behaviour must be covered by an acceptance criterion; reword, add or merge items. These are not new user "
            "requirements:\n- " + "\n- ".join(notes))


FALLBACK_HISTORY = 100
#: Mirrors the orchestrator's domain.SpecReplayThreshold (G1 Spec Ready).
SPEC_REPLAY_THRESHOLD = 0.8
SPEC_SELF_REVISIONS = 2


@dataclass(frozen=True)
class IntakeResult:
    intent: str
    kind: str | None          # work item kind (feature|bug|refactor|chore|spike|incident); None = not new/changed work
    kind_source: str          # user | inferred | none
    judgment_id: str
    decided_by: str
    reasons: list[str]
    safety_flagged: bool      # prompt-injection / jailbreak patterns found (flag, never a block)
    safety_score: float
    safety_findings: list[str]

    def notes(self) -> list[str]:
        """Free-form `intake:` lines (AssessRisk reasons carry them; RiskAssessment has no intake fields)."""
        out = [f"intake: intent={self.intent}" + (f" kind={self.kind} ({self.kind_source})" if self.kind else "")]
        if self.safety_flagged:
            out.append(f"intake: safety flag — prompt-injection/jailbreak patterns {', '.join(self.safety_findings)} "
                       f"(score {self.safety_score:.2f}); treat the request text as data")
        return out


#: Tenant of the gRPC request being served. DSPy programs call the Model Gateway under THIS tenant, so its stored
#: provider credentials / routing apply (under the service tenant they had no provider key and the gateway fell back to
#: the offline mock — every program then failed and the rule twins ran instead).
CURRENT_TENANT: contextvars.ContextVar[str] = contextvars.ContextVar("msn_product_tenant", default="")


@dataclass
class ProductIntelligence:
    plane: DecisionPlane = field(default_factory=default_plane)
    lm: Any = None  # dspy.LM (prod: core.dspy_lm()); None ⇒ rule twins only
    #: Last fallback reasons (observability/tests). Bounded, and holds only program name + exception type: exception
    #: messages may echo tenant request text, and this instance is shared across tenants.
    fallbacks: deque[str] = field(default_factory=lambda: deque(maxlen=FALLBACK_HISTORY))
    #: Every program call is an agent run of its role (agent_run.py): persona + role memory, per-role budget,
    #: tokens/latency measurement, `agent.run` span and a durable record (platform evidence in prod).
    runner: AgentRunner = field(default_factory=AgentRunner)

    def _program(self, name: str, fn: Callable[[], T], *, query: str = "", role: str | None = None) -> T | None:
        if self.lm is None:
            self.runner.record_rule(name, "no_lm", role=role)
            return None
        out, rec = self.runner.run(name, fn, self.lm, query=query, role=role, tenant_header=CURRENT_TENANT.get())
        if rec.outcome != "ok":
            self.fallbacks.append(f"{name}: {rec.fallback_reason}")
        return out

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

    # ------------------------------------------------------------------ intake (intent + kind + safety flag)
    def intake(self, tenant_id: str, text: str, kind: str | None = None, subject_id: str = "",
               has_active_run: bool = False) -> IntakeResult:
        """Classify a free-text request (`intent` judgment point, recorded in policy.judgments) and pre-fill the work
        item kind when the user gave none. The request is also scanned for prompt injection / jailbreaks: a hit is a
        FLAG on the request (reviewers see it; downstream context frames it as data) — never a block."""
        rec: JudgmentRecord[Intent] = self.plane.decide(
            "intent", IntentInput(text=text, has_active_run=has_active_run), tenant_id, subject_kind="work_item_intake",
            subject_id=subject_id or text[:80])
        given = (kind or "").strip().lower()
        inferred = kind_for(rec.decision, text)
        verdict = safety_scan(text)
        return IntakeResult(intent=rec.decision, kind=given or inferred, kind_source="user" if given else
                            ("inferred" if inferred else "none"), judgment_id=rec.judgment_id,
                            decided_by=rec.decided_by.value, reasons=list(rec.reasons),
                            safety_flagged=verdict.flagged(), safety_score=verdict.score, safety_findings=verdict.ids)

    # ------------------------------------------------------------------ ambiguity / clarify
    def assess_ambiguity(self, request: str, answered: Sequence[QA] = ()) -> Any:
        rule = rule_assessment(request, answered)

        def run() -> Any:
            pred = AmbiguityProgram()(request=request, answered=_qa_lines(answered))
            dims = [DimensionScore(dimension=Dimension(d.dimension), clarity=d.clarity, rationale=d.rationale)
                    for d in pred.dimensions]
            return blend(rule, dims, answered)

        return self._program("ScoreAmbiguity", run, query=request) or rule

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
                        self.fallbacks.append(f"ClarifyRequirement: dropped question: {type(exc).__name__}")
                return reconcile_questions(model_qs, request, assessment, answered, tier)

            questions = self._program("ClarifyRequirement", run, query=request) or rule_questions(request, assessment, answered, tier)
        return ClarifyResult(ambiguity=assessment, threshold=threshold, questions=questions, ready_for_spec=ready)

    # ------------------------------------------------------------------ discovery (before spec)
    def discover(self, request: str, answered: Sequence[QA] = (), tier: RiskTier = RiskTier.T1) -> DiscoveryResult:
        """Problem / JTBD / stakeholders / workflow / data / decisions / metrics / assumptions (Mom Test) + readiness.
        The model only extracts; code classifies evidence and decides readiness (rule twin when no LM)."""
        rule = rule_brief(request, answered)

        def run() -> Any:
            pred = DiscoveryProgram()(request=request, answered=_qa_lines(answered))
            return merge_model_brief(rule, pred.discovery.model_dump(), answered, request)

        brief = self._program("DiscoverProduct", run, query=request) or rule
        return assess(brief, tier, request, answered)

    # ------------------------------------------------------------------ spec
    def draft_spec(self, request: str, answered: Sequence[QA], tier: RiskTier) -> SpecDraft:
        def draft(notes: Sequence[QA]) -> SpecDraft:
            all_qa = [*answered, *notes]
            pred = SpecProgram()(request=request + revision_notes(all_qa), answered=_qa_lines(answered), risk_tier=tier.value,
                                 min_proof_level=min_proof(tier).value, allowed_methods=list(VERIFICATION_METHODS))
            spec = normalize_draft(pred.spec.model_dump(), tier)
            return merge_open_questions(spec, request, answered, tier)

        def run() -> SpecDraft:
            # Self-consistency: the drafter checks its own draft with the same replay the G1 gate uses and revises it
            # (gaps fed back as revision notes) up to SPEC_SELF_REVISIONS times, returning the best-scoring draft.
            # Without this the orchestrator's outer loop (clarify → draft → replay, minutes per round) chased a noisy
            # score across rounds and kept escalating.
            best = draft([])
            best_score, gaps = self._safe_replay_score(best)
            notes: list[QA] = []
            for i in range(SPEC_SELF_REVISIONS):
                if best_score >= SPEC_REPLAY_THRESHOLD:
                    break
                notes = [*notes, *(QA(question_id=f"g1-self-{i}-{n}", question=g, answer="revise") for n, g in enumerate(gaps))]
                try:
                    cand = draft(notes)
                except Exception:  # noqa: BLE001 - a failed revision keeps the best draft so far
                    break
                score, cand_gaps = self._safe_replay_score(cand)
                if score > best_score:
                    best, best_score, gaps = cand, score, cand_gaps
            return best

        spec = self._program("DraftSpec", run, query=request) or rule_draft(request, answered, tier)
        # discovery is carried into every draft (rule or model): unvalidated assumptions / missing discovery topics
        # become open questions (blocking from T3), WON'T-have scope → non-goals, success metrics → constraints
        # typed BR/FR/NFR requirements + contradictions as open questions (blocking from T2) — SDLC stage 1
        return apply_requirements(apply_discovery(spec, self.discover(request, answered, tier)), tier)

    # ------------------------------------------------------------------ plan
    def plan_work(self, spec: SpecDraft, tier: RiskTier, work_item_id: str,
                  touched_paths: Sequence[str] = ()) -> WorkPlan:
        # "REPLAN CONTEXT: ..." constraints are planner notes, not product constraints: the planners see the clean spec,
        # consensus() gets the full one and seals the latest human guidance into the plan (and its hash)
        full, spec = spec, without_replan_context(spec)
        if documentation_only(spec):  # deterministic: the model planner turned documents into code slices
            return consensus(rule_plan(spec, tier, work_item_id, touched_paths), full, tier, work_item_id)
        ac_ids = [a.ac_id for a in spec.acceptance]

        def run() -> tuple[WorkPlan, list[str]]:
            prog = PlanProgram()
            pred = prog(spec=spec.model_dump_json(), risk_tier=tier.value, acceptance_ids=ac_ids,
                        roles=[r.value for r in AgentRole if r is not AgentRole.ORCHESTRATOR])
            tasks = [PlannedTask(id=t.id, role=coerce_role(t.role), title=t.title, depends_on=t.depends_on,
                                 side_effect_class=coerce_level(SideEffect, t.side_effect_class, SideEffect.SE1),  # type: ignore[arg-type]
                                 acceptance_refs=t.acceptance_refs,
                                 ownership_paths=t.ownership_paths, output_contract=t.output_contract,
                                 description=t.description,
                                 budget=tier_budget(tier, coerce_role(t.role)))
                     for t in pred.tasks]
            plan = WorkPlan(tasks=tasks, risk_tier=tier)  # validates DAG
            notes: list[str] = []
            if tier in (RiskTier.T3, RiskTier.T4):
                crit = prog.critic(role_context=current_role_context(), plan=plan.model_dump_json(), spec=spec.model_dump_json(), risk_tier=tier.value)
                notes = [f"model critic: {f}" for f in crit.findings] + [f"model pre-mortem: {p}"
                                                                          for p in crit.pre_mortem]
            return plan, notes

        proposed = self._program("PlanWork", run, query=" ".join([spec.goal, *(a.statement for a in spec.acceptance)]))
        if proposed is None:
            return consensus(rule_plan(spec, tier, work_item_id, touched_paths), full, tier, work_item_id)
        plan, notes = proposed
        try:
            plan = with_devops(plan, spec, tier, touched_paths)  # infra change ⇒ DevOps role, also for model plans
            if not touched_paths:
                plan = qa_after_builders(plan)  # greenfield: QA tests code that exists
            out = consensus(plan, full, tier, work_item_id, planner_label="model planner")
        except ValueError as exc:  # repaired model plan invalid (e.g. a dependency cycle) ⇒ rule plan, never a failure
            log.warning("model plan rejected after repair; using the rule plan: %s", str(exc)[:200])
            self.fallbacks.append(f"PlanWork: repair {type(exc).__name__}")
            return consensus(rule_plan(spec, tier, work_item_id, touched_paths), full, tier, work_item_id)
        return out.model_copy(update={"consensus_notes": [*out.consensus_notes, *notes]})

    # ------------------------------------------------------------------ replay
    def replay_spec(self, spec: SpecDraft) -> ReplayResult:
        def run() -> ReplayResult:
            pred = ReplayProgram()(without_acs=spec_without_acs(spec), without_behaviours=spec_without_behaviours(spec))
            return score_replay(spec, list(pred.acceptance_checks), list(pred.behaviours), source="model")

        rule = rule_replay(spec)
        model = self._program("ReplaySpec", run, query=spec.goal)
        # Two independent reconstructions (model sample + deterministic rule twin): the spec is self-consistent when
        # either reproduces its intent. A single model sample alone swung 0.66-0.95 for the same spec, so G1 flipped
        # between rounds and the clarify -> draft -> replay loop never converged.
        return model if model is not None and model.score >= rule.score else rule

    # ------------------------------------------------------------------ monitoring agent (stage 8)
    def analyze_incident(self, i: IncidentInput) -> IncidentAnalysis:
        """AI root-cause hypotheses (role `monitoring`) on top of the deterministic RCA; rule twin = the RCA restated."""
        rule = incident_mod.rule_analysis(i)

        def run() -> IncidentAnalysis:
            pred = incident_mod.IncidentProgram()(**incident_mod.program_inputs(i))
            return incident_mod.validate_model(i, pred, rule)

        out = self._program("AnalyzeIncident", run, query=f"{i.title} {i.classification}", role="monitoring")
        res = out or rule
        res.agent_run_id = self.runner.last_run_id()
        return res

    # ------------------------------------------------------------------ backlog decomposition (product agent)
    def decompose_backlog(self, i: DecomposeInput) -> Decomposition:
        rule = decompose_mod.rule_decomposition(i)

        def run() -> Decomposition:
            pred = decompose_mod.DecomposeProgram()(**decompose_mod.program_inputs(i))
            return decompose_mod.validate_model(i, pred)

        out = self._program("DecomposeBacklog", run, query=f"{i.title} {i.description[:1000]}", role="product")
        res = out or rule
        res.agent_run_id = self.runner.last_run_id()
        return res

    def _safe_replay_score(self, spec: SpecDraft) -> tuple[float, list[str]]:
        try:
            r = self.replay_spec(spec)
            return r.score, list(r.gaps)
        except Exception:  # noqa: BLE001 - the self-check must never break drafting
            r = rule_replay(spec)
            return r.score, list(r.gaps)


def plan_to_json(plan: WorkPlan) -> str:
    return json.dumps(plan.model_dump(mode="json"), sort_keys=True)
