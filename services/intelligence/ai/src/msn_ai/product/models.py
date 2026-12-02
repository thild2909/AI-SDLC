"""Typed domain models of Product Intelligence (docs/03 §4–5.1). Every program output is validated through these."""
from __future__ import annotations

import hashlib
import json
import re
from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from msn_ai.core.vocabulary import AgentRole, ProofLevel, RiskTier, SideEffect, at_least


class Dimension(StrEnum):
    """Clarity dimensions of a requirement (OMC deep-interview style ambiguity scoring)."""

    GOAL = "goal"
    USERS = "users"
    SCOPE = "scope"
    BEHAVIOUR = "behaviour"
    EDGE_CASES = "edge_cases"
    ACCEPTANCE = "acceptance"
    CONSTRAINTS = "constraints"


DIMENSION_WEIGHTS: dict[Dimension, float] = {
    Dimension.GOAL: 0.20, Dimension.USERS: 0.10, Dimension.SCOPE: 0.15, Dimension.BEHAVIOUR: 0.15,
    Dimension.EDGE_CASES: 0.10, Dimension.ACCEPTANCE: 0.20, Dimension.CONSTRAINTS: 0.10,
}
MAX_QUESTIONS_PER_ROUND = 4

VerificationMethod = Literal[
    "unit_test", "integration_test", "api_test", "contract_test", "e2e", "visual", "a11y", "static_analysis",
    "security_scan", "performance_test", "manual_review",
]
VERIFICATION_METHODS: tuple[str, ...] = (
    "unit_test", "integration_test", "api_test", "contract_test", "e2e", "visual", "a11y", "static_analysis",
    "security_scan", "performance_test", "manual_review",
)
# Highest proof level each method can produce (docs/03 §3.4). manual_review is an LLM/human opinion ⇒ P0/P1.
METHOD_PROOF: dict[str, ProofLevel] = {
    "static_analysis": ProofLevel.P1, "manual_review": ProofLevel.P1, "security_scan": ProofLevel.P1,
    "unit_test": ProofLevel.P2, "integration_test": ProofLevel.P3, "api_test": ProofLevel.P3,
    "contract_test": ProofLevel.P3, "e2e": ProofLevel.P3, "visual": ProofLevel.P3, "a11y": ProofLevel.P3,
    "performance_test": ProofLevel.P3,
}

#: EARS behaviour, in any casing: "When <trigger>, the system shall <response>." / "The system shall ..." (canonical
#: "WHEN ... THE SYSTEM SHALL ..." still matches), or the readable "When <condition>, <outcome>." sentence that
#: spec.ears_from / readable_behaviour build from an acceptance criterion's When/Then. Users read behaviours as
#: requirements (FR-n), so the readable form is the stored one; there is no separate machine field.
EARS_RE = re.compile(r"^(?:(?:WHEN|WHILE|IF|WHERE|THE)\b.*\bSHALL\b|(?:WHEN|WHILE|IF|WHERE)\b[^,]*\S,\s*\S)",
                     re.DOTALL | re.IGNORECASE)


class QA(BaseModel):
    question_id: str = ""
    question: str = ""
    answer: str

    def dimension(self) -> Dimension | None:
        m = re.match(r"^Q-([a-z_]+)", self.question_id)
        if m and m.group(1) in Dimension.__members__.values():
            return Dimension(m.group(1))
        return None


class DimensionScore(BaseModel):
    dimension: Dimension
    clarity: float = Field(ge=0.0, le=1.0)
    rationale: str = ""


class AmbiguityAssessment(BaseModel):
    dimensions: list[DimensionScore]
    score: float = Field(ge=0.0, le=1.0)  # 0 = perfectly clear, 1 = nothing known
    source: Literal["rule", "model", "blend"] = "rule"

    def clarity(self, d: Dimension) -> float:
        return next((x.clarity for x in self.dimensions if x.dimension is d), 0.0)

    def weakest(self) -> list[Dimension]:
        """Dimensions ordered by weighted unclarity (largest contribution to the score first)."""
        return [x.dimension for x in sorted(self.dimensions,
                                            key=lambda x: (-DIMENSION_WEIGHTS[x.dimension] * (1 - x.clarity),
                                                           list(Dimension).index(x.dimension)))]


class ClarifyQuestion(BaseModel):
    question_id: str
    text: str = Field(min_length=5)
    options: list[str] = Field(min_length=2)
    recommended: str
    dimension: Dimension
    blocking: bool = False
    rationale: str = ""

    @model_validator(mode="after")
    def _recommended_is_an_option(self) -> ClarifyQuestion:
        if self.recommended not in self.options:
            raise ValueError("recommended answer must be one of the options")
        return self


class ClarifyResult(BaseModel):
    ambiguity: AmbiguityAssessment
    threshold: float
    questions: list[ClarifyQuestion] = Field(max_length=MAX_QUESTIONS_PER_ROUND)
    ready_for_spec: bool


class AcceptanceCriterion(BaseModel):
    ac_id: str = Field(pattern=r"^AC-\d+$")
    statement: str = Field(min_length=10)
    given: str = Field(min_length=1)
    when: str = Field(min_length=1)
    then: str = Field(min_length=1)
    verification_methods: list[VerificationMethod] = Field(min_length=1)
    min_proof_level: ProofLevel

    @model_validator(mode="after")
    def _methods_reach_proof_level(self) -> AcceptanceCriterion:
        best = max((METHOD_PROOF[m] for m in self.verification_methods), key=lambda p: list(ProofLevel).index(p))
        if not at_least(best, self.min_proof_level):
            raise ValueError(f"{self.ac_id}: methods {self.verification_methods} cannot reach {self.min_proof_level}")
        return self


class Behaviour(BaseModel):
    id: str = Field(pattern=r"^BHV-\d+$")
    ears: str

    @field_validator("ears")
    @classmethod
    def _ears(cls, v: str) -> str:
        if not EARS_RE.match(v.strip()):
            raise ValueError("behaviour must be EARS: 'When <trigger>, the system shall <response>.' or "
                             "'When <condition>, <outcome>.'")
        return v.strip()


class OpenQuestion(BaseModel):
    id: str = Field(pattern=r"^OQ-\d+$")
    text: str
    owner: str = "product"
    blocking: bool = False
    dimension: Dimension | None = None
    options: list[str] = Field(default_factory=list)
    recommended: str = ""


RequirementKind = Literal["business", "functional", "non_functional"]


class Requirement(BaseModel):
    """Typed requirement (product/requirements.py): BR-n business, FR-n functional, NFR-n non-functional."""
    id: str = Field(pattern=r"^(BR|FR|NFR|X)-\d+$")
    kind: RequirementKind
    text: str = Field(min_length=1)
    priority: str = ""  # MoSCoW must | should | could | wont (optional)
    acceptance_refs: list[str] = Field(default_factory=list)
    source: str = ""  # goal | BHV-n | AC-n | constraint n | model


class SpecDraft(BaseModel):
    """4-layer spec (Easy-Vibe): goal → behaviours (EARS) → rules → acceptance evidence; + non-goals/open questions."""

    goal: str = Field(min_length=3)
    non_goals: list[str] = Field(default_factory=list)
    behaviours: list[Behaviour] = Field(default_factory=list)
    rules: list[str] = Field(default_factory=list)
    acceptance: list[AcceptanceCriterion] = Field(min_length=1)
    open_questions: list[OpenQuestion] = Field(default_factory=list)
    constraints: list[str] = Field(default_factory=list)
    requirements: list[Requirement] = Field(default_factory=list)

    @model_validator(mode="after")
    def _unique_ids(self) -> SpecDraft:
        for label, ids in (("acceptance", [a.ac_id for a in self.acceptance]),
                           ("behaviour", [b.id for b in self.behaviours]),
                           ("open question", [q.id for q in self.open_questions])):
            if len(ids) != len(set(ids)):
                raise ValueError(f"duplicate {label} ids")
        return self

    def blocking_questions(self) -> list[OpenQuestion]:
        return [q for q in self.open_questions if q.blocking]


class TaskBudget(BaseModel):
    tokens: int = Field(ge=0)
    usd: float = Field(ge=0)
    wall_clock_sec: int = Field(ge=0)
    tool_calls: int = Field(ge=0)
    repair_loops: int = Field(ge=0, default=0)


class PlannedTask(BaseModel):
    model_config = ConfigDict(frozen=False)

    id: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_.-]*$")
    role: AgentRole
    title: str = Field(min_length=3)
    depends_on: list[str] = Field(default_factory=list)
    side_effect_class: SideEffect = SideEffect.SE1
    acceptance_refs: list[str] = Field(default_factory=list)
    ownership_paths: list[str] = Field(default_factory=list)
    output_contract: str = ""
    budget: TaskBudget
    # For humans (console): what the task does, why (which acceptance criteria), done when. Presentation only: excluded
    # from the plan hash (HASH_EXCLUDED_FIELDS), filled by describe.describe_tasks when the planner left it empty.
    description: str = ""
    # Ordering hints (planning.prioritize). Internal only: the proto PlannedTask has no such fields, so they travel as
    # `priority=` / `critical_path=` consensus notes (like `risk_tier=`) and are excluded from the plan hash.
    priority: int = 0  # 1 = schedule first (longest remaining path to a sink); 0 = not computed
    on_critical_path: bool = False


ORDERING_FIELDS = frozenset({"priority", "on_critical_path"})
#: Task fields that never change the sealed plan hash (ordering hints + the human description).
HASH_EXCLUDED_FIELDS = ORDERING_FIELDS | {"description"}
#: consensus note carrying the reviewer guidance of a re-plan (planning.consensus). Task descriptions are excluded from
#: the hash, so the guidance enters the plan hash through this note (it travels in proto consensus_notes).
REVISION_NOTE_PREFIX = "revision_guidance="


class ConsensusRound(BaseModel):
    round: int
    planner: str
    architect: str
    critic: list[str]
    resolved: bool


class PlanCycleError(ValueError):
    pass


class WorkPlan(BaseModel):
    tasks: list[PlannedTask] = Field(min_length=1)
    risk_tier: RiskTier = RiskTier.T1
    consensus_required: bool = False
    consensus_agreed: bool = True
    rounds: list[ConsensusRound] = Field(default_factory=list)
    pre_mortem: list[str] = Field(default_factory=list)
    consensus_notes: list[str] = Field(default_factory=list)
    plan_hash: str = ""

    @model_validator(mode="after")
    def _dag(self) -> WorkPlan:
        ids = [t.id for t in self.tasks]
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate task ids")
        known = set(ids)
        for t in self.tasks:
            missing = [d for d in t.depends_on if d not in known]
            if missing:
                raise ValueError(f"task {t.id} depends on unknown task(s) {missing}")
            if t.id in t.depends_on:
                raise PlanCycleError(f"task {t.id} depends on itself")
        self.topological_order()
        return self

    def task(self, task_id: str) -> PlannedTask:
        return next(t for t in self.tasks if t.id == task_id)

    def topological_order(self) -> list[str]:
        indeg = {t.id: len(set(t.depends_on)) for t in self.tasks}
        children: dict[str, list[str]] = {t.id: [] for t in self.tasks}
        for t in self.tasks:
            for d in set(t.depends_on):
                children[d].append(t.id)
        order: list[str] = []
        frontier = [t.id for t in self.tasks if indeg[t.id] == 0]
        while frontier:
            n = frontier.pop(0)
            order.append(n)
            for c in children[n]:
                indeg[c] -= 1
                if indeg[c] == 0:
                    frontier.append(c)
        if len(order) != len(self.tasks):
            raise PlanCycleError("task graph has a cycle")
        return order

    def ancestors(self, task_id: str) -> set[str]:
        seen: set[str] = set()
        stack = list(self.task(task_id).depends_on)
        while stack:
            n = stack.pop()
            if n not in seen:
                seen.add(n)
                stack.extend(self.task(n).depends_on)
        return seen

    def ordered(self, a: str, b: str) -> bool:
        return a in self.ancestors(b) or b in self.ancestors(a)

    def sinks(self) -> list[str]:
        used = {d for t in self.tasks for d in t.depends_on}
        return [t.id for t in self.tasks if t.id not in used]

    @property
    def revision_guidance(self) -> str:
        """The reviewer's change request this plan was re-planned for ("" for a first plan)."""
        return next((n[len(REVISION_NOTE_PREFIX):].strip() for n in self.consensus_notes
                     if n.startswith(REVISION_NOTE_PREFIX)), "")

    def compute_hash(self) -> str:
        body: dict[str, object] = {"tier": self.risk_tier.value,
                                   "tasks": [t.model_dump(mode="json", exclude=set(HASH_EXCLUDED_FIELDS))
                                             for t in sorted(self.tasks, key=lambda t: t.id)]}
        if self.revision_guidance:  # a re-plan for new reviewer guidance is a new plan (first plans hash as before)
            body["revision"] = self.revision_guidance
        return hashlib.sha256(json.dumps(body, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    def sealed(self) -> WorkPlan:
        return self.model_copy(update={"plan_hash": self.compute_hash()})


class ReplayResult(BaseModel):
    score: float = Field(ge=0.0, le=1.0)
    gaps: list[str] = Field(default_factory=list)
    ac_recall: float = 0.0
    behaviour_recall: float = 0.0
    source: Literal["rule", "model"] = "rule"
