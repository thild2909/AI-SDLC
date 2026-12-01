"""Memory Requirement Profiles (docs/07 §7.2) — typed CODE, never YAML (CONVENTIONS rule 1).

One profile per role × task type, versioned (`developer.bugfix@3`), calibrated by the SE-Memory benchmark. The core
shape follows docs/07 §7.2 (forms, domains with k/required/status filter, token_budget_share, abstain_below_score),
extended with ranking weights, form quotas (procedural strategy), writable domains (RBAC) and status.

The docs' free-text `filter:` expressions (`signature ~ task.error_signature`, `affects ∩ task.components`) are
expressed as typed signals instead: `status_in` per domain, task `subjects`/`components` (exact + graph strategies,
applicability score) and query relevance.
"""
from __future__ import annotations

from collections.abc import Iterable
from typing import Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from msn_ai.core.vocabulary import AgentRole

from .errors import MemoryError
from .ranking import TASK_TYPE_WEIGHTS, RankingWeights
from .types import LifecycleStatus, MemoryDomain, MemoryForm

ProfileStatus = Literal["active", "shadow", "deprecated"]


class DomainSlot(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    domain: MemoryDomain
    k: int = Field(gt=0)
    required: bool = False
    #: Statuses eligible for injection from this domain (default validated + approved).
    status_in: tuple[LifecycleStatus, ...] | None = None


class FormQuota(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    form: MemoryForm
    k: int = Field(gt=0)


class RequirementProfile(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    name: str = Field(min_length=1, description="<role>.<task_type> without version")
    version: int = Field(ge=1)
    role: AgentRole
    task_type: str = "default"
    description: str | None = None
    forms: tuple[MemoryForm, ...] = Field(min_length=1)
    domains: tuple[DomainSlot, ...] = ()
    form_quotas: tuple[FormQuota, ...] = ()
    token_budget_share: float = Field(ge=0, le=1)
    abstain_below_score: float = Field(ge=0, le=1)
    relevance_floor: float = Field(default=0.1, ge=0, le=1)
    max_items: int = Field(default=12, gt=0)
    include_candidates_in_shadow: bool = True
    weights: RankingWeights | None = None
    writable_domains: tuple[MemoryDomain, ...] = ()
    status: ProfileStatus = "active"

    @model_validator(mode="after")
    def _check(self) -> Self:
        if "@" in self.name:
            raise ValueError("name must not embed a version; use `version`")
        if not self.domains and not self.form_quotas:
            raise ValueError(f"profile {self.name} selects nothing (no domains or form_quotas)")
        return self

    @property
    def profile_id(self) -> str:
        return f"{self.name}@{self.version}"

    @property
    def ranking_weights(self) -> RankingWeights:
        return self.weights or TASK_TYPE_WEIGHTS.get(self.task_type, TASK_TYPE_WEIGHTS["default"])


def _p(name: str, version: int, role: AgentRole, *, task_type: str = "default", description: str | None = None,
       forms: Iterable[MemoryForm], domains: Iterable[DomainSlot] = (), quotas: Iterable[FormQuota] = (),
       share: float, abstain: float = 0.35, weights: RankingWeights | None = None,
       writable: Iterable[MemoryDomain] = ()) -> RequirementProfile:
    return RequirementProfile(
        name=name, version=version, role=role, task_type=task_type, description=description, forms=tuple(forms),
        domains=tuple(domains), form_quotas=tuple(quotas), token_budget_share=share, abstain_below_score=abstain,
        weights=weights, writable_domains=tuple(writable))


F, D, S = MemoryForm, MemoryDomain, LifecycleStatus
APPROVED_ONLY = (S.APPROVED,)
_DEV_FORMS = (F.WORKING, F.SEMANTIC, F.EPISODIC, F.PROCEDURAL)
_DEV_WRITES = (D.FAILURE, D.TASK, D.LEARNING, D.NEGATIVE)

#: docs/07 §7.2 table, as code. Working memory is restored via WorkingMemory, never via retrieve().
DEFAULT_PROFILES: tuple[RequirementProfile, ...] = (
    _p("product.default", 1, AgentRole.PRODUCT, description="Product discovery / PRD work.",
       forms=(F.SEMANTIC, F.EPISODIC),
       domains=(DomainSlot(domain=D.PROJECT, k=6, required=True), DomainSlot(domain=D.PREFERENCE, k=4),
                DomainSlot(domain=D.GLOSSARY, k=4)),
       quotas=(FormQuota(form=F.EPISODIC, k=3),), share=0.2, writable=(D.PROJECT, D.GLOSSARY, D.PREFERENCE)),
    _p("ba.default", 1, AgentRole.BA, description="Requirements analysis and acceptance-criteria drafting.",
       forms=(F.SEMANTIC,),
       domains=(DomainSlot(domain=D.PROJECT, k=6, required=True),
                DomainSlot(domain=D.DECISION, k=4, status_in=APPROVED_ONLY), DomainSlot(domain=D.GLOSSARY, k=4)),
       share=0.2, writable=(D.PROJECT, D.GLOSSARY)),
    _p("architect.default", 1, AgentRole.ARCHITECT,
       description="Architecture / ADR work. Negative memory prevents re-proposing rejected options (M9).",
       forms=(F.SEMANTIC, F.EPISODIC, F.PROCEDURAL),
       domains=(DomainSlot(domain=D.ARCHITECTURE, k=6, required=True),
                DomainSlot(domain=D.DECISION, k=6, required=True), DomainSlot(domain=D.NEGATIVE, k=5),
                DomainSlot(domain=D.REPOSITORY, k=4), DomainSlot(domain=D.ENVIRONMENT, k=3)),
       share=0.3, weights=RankingWeights(relevance=0.35, temporal=0.1, authority=0.3, applicability=0.15, evidence=0.1),
       writable=(D.DECISION, D.ARCHITECTURE, D.NEGATIVE)),
    _p("developer.default", 1, AgentRole.DEVELOPER, forms=_DEV_FORMS,
       domains=(DomainSlot(domain=D.REPOSITORY, k=6, required=True),
                DomainSlot(domain=D.DECISION, k=3, status_in=APPROVED_ONLY), DomainSlot(domain=D.ARCHITECTURE, k=3),
                DomainSlot(domain=D.FAILURE, k=4), DomainSlot(domain=D.NEGATIVE, k=3), DomainSlot(domain=D.SHARED, k=3),
                DomainSlot(domain=D.VERIFICATION, k=2)),
       quotas=(FormQuota(form=F.PROCEDURAL, k=2), FormQuota(form=F.EPISODIC, k=2)), share=0.25, writable=_DEV_WRITES),
    _p("developer.bugfix", 3, AgentRole.DEVELOPER, task_type="bugfix", description="docs/07 §7.2 example profile.",
       forms=_DEV_FORMS,
       domains=(DomainSlot(domain=D.REPOSITORY, k=8, required=True), DomainSlot(domain=D.FAILURE, k=5),
                DomainSlot(domain=D.DECISION, k=3, status_in=APPROVED_ONLY), DomainSlot(domain=D.VERIFICATION, k=3),
                DomainSlot(domain=D.NEGATIVE, k=2)),
       quotas=(FormQuota(form=F.PROCEDURAL, k=2),), share=0.25, writable=_DEV_WRITES),
    _p("developer.feature", 1, AgentRole.DEVELOPER, task_type="feature", forms=_DEV_FORMS,
       domains=(DomainSlot(domain=D.PROJECT, k=4), DomainSlot(domain=D.ARCHITECTURE, k=4, required=True),
                DomainSlot(domain=D.REPOSITORY, k=6, required=True),
                DomainSlot(domain=D.DECISION, k=4, status_in=APPROVED_ONLY), DomainSlot(domain=D.FAILURE, k=3),
                DomainSlot(domain=D.SHARED, k=3)),
       quotas=(FormQuota(form=F.PROCEDURAL, k=2),), share=0.25, writable=_DEV_WRITES),
    _p("developer.migration", 1, AgentRole.DEVELOPER, task_type="migration", forms=_DEV_FORMS,
       domains=(DomainSlot(domain=D.REPOSITORY, k=6, required=True), DomainSlot(domain=D.ENVIRONMENT, k=4),
                DomainSlot(domain=D.DECISION, k=3, status_in=APPROVED_ONLY), DomainSlot(domain=D.FAILURE, k=5),
                DomainSlot(domain=D.NEGATIVE, k=3), DomainSlot(domain=D.LEARNING, k=3)),
       quotas=(FormQuota(form=F.PROCEDURAL, k=3),), share=0.3, writable=_DEV_WRITES),
    _p("qa.default", 1, AgentRole.QA, forms=(F.SEMANTIC, F.EPISODIC, F.PROCEDURAL),
       domains=(DomainSlot(domain=D.VERIFICATION, k=6, required=True), DomainSlot(domain=D.FAILURE, k=4),
                DomainSlot(domain=D.PROJECT, k=4), DomainSlot(domain=D.SHARED, k=3)),
       quotas=(FormQuota(form=F.PROCEDURAL, k=2),), share=0.25, writable=(D.VERIFICATION, D.FAILURE)),
    _p("security.default", 1, AgentRole.SECURITY, forms=(F.SEMANTIC, F.EPISODIC, F.PROCEDURAL),
       domains=(DomainSlot(domain=D.SECURITY, k=6, required=True),
                DomainSlot(domain=D.ORGANIZATION, k=4, status_in=APPROVED_ONLY), DomainSlot(domain=D.FAILURE, k=3),
                DomainSlot(domain=D.VERIFICATION, k=3)),
       share=0.25, weights=RankingWeights(relevance=0.35, temporal=0.1, authority=0.3, applicability=0.1, evidence=0.15),
       writable=(D.SECURITY, D.FAILURE)),
    _p("devops.default", 1, AgentRole.DEVOPS, forms=(F.SEMANTIC, F.EPISODIC, F.PROCEDURAL),
       domains=(DomainSlot(domain=D.ENVIRONMENT, k=6, required=True), DomainSlot(domain=D.FAILURE, k=4)),
       quotas=(FormQuota(form=F.EPISODIC, k=3), FormQuota(form=F.PROCEDURAL, k=3)), share=0.25,
       writable=(D.ENVIRONMENT, D.TASK, D.FAILURE)),
    _p("reviewer.default", 1, AgentRole.REVIEWER, task_type="review", forms=(F.SEMANTIC, F.EPISODIC),
       domains=(DomainSlot(domain=D.ARCHITECTURE, k=4, required=True), DomainSlot(domain=D.REPOSITORY, k=4),
                DomainSlot(domain=D.VERIFICATION, k=4), DomainSlot(domain=D.ORGANIZATION, k=4, status_in=APPROVED_ONLY)),
       share=0.2, writable=(D.VERIFICATION,)),
    _p("orchestrator.default", 1, AgentRole.ORCHESTRATOR, task_type="planning", forms=(F.SEMANTIC, F.EPISODIC),
       domains=(DomainSlot(domain=D.TASK, k=6), DomainSlot(domain=D.SHARED, k=4), DomainSlot(domain=D.LEARNING, k=4)),
       quotas=(FormQuota(form=F.EPISODIC, k=3),), share=0.15, abstain=0.3, writable=(D.TASK, D.LEARNING, D.STRATEGIC)),
)

#: The nine roles of docs/07 §7.2.
DOCS_07_ROLES: tuple[AgentRole, ...] = (AgentRole.PRODUCT, AgentRole.BA, AgentRole.ARCHITECT, AgentRole.DEVELOPER,
                                        AgentRole.QA, AgentRole.SECURITY, AgentRole.DEVOPS, AgentRole.REVIEWER,
                                        AgentRole.ORCHESTRATOR)


class ProfileRegistry:
    def __init__(self, profiles: Iterable[RequirementProfile] = DEFAULT_PROFILES) -> None:
        self._by_name: dict[str, dict[int, RequirementProfile]] = {}
        for p in profiles:
            self.register(p)

    def register(self, p: RequirementProfile) -> None:
        versions = self._by_name.setdefault(p.name, {})
        if p.version in versions:
            raise MemoryError("INVALID_INPUT", f"Duplicate profile {p.profile_id}")
        versions[p.version] = p

    def get(self, profile_id: str) -> RequirementProfile:
        """`developer.bugfix` → latest active version; `developer.bugfix@3` → exact version."""
        name, _, v = profile_id.partition("@")
        versions = self._by_name.get(name)
        if not versions:
            raise MemoryError("UNKNOWN_PROFILE", f"Unknown memory requirement profile '{profile_id}'")
        if v:
            p = versions.get(int(v)) if v.isdigit() else None
            if p is None:
                raise MemoryError("UNKNOWN_PROFILE", f"Unknown memory requirement profile version '{profile_id}'")
            return p
        active = sorted((p for p in versions.values() if p.status == "active"), key=lambda p: -p.version)
        if not active:
            raise MemoryError("UNKNOWN_PROFILE", f"No active version of profile '{name}'")
        return active[0]

    def has(self, profile_id: str) -> bool:
        try:
            self.get(profile_id)
            return True
        except MemoryError:
            return False

    def for_role(self, role: AgentRole, task_type: str = "default") -> RequirementProfile:
        """Profile for role × task type, falling back to `<role>.default`."""
        key = f"{role.value}.{task_type}"
        return self.get(key) if self.has(key) else self.get(f"{role.value}.default")

    def list(self) -> list[RequirementProfile]:
        return sorted((p for v in self._by_name.values() for p in v.values()), key=lambda p: p.profile_id)

    def writable_domains(self, role: AgentRole) -> tuple[MemoryDomain, ...] | None:
        """Union of writable domains over the role's active profiles; None when the role declares none."""
        out: dict[MemoryDomain, None] = {}
        for p in self.list():
            if p.role == role and p.status == "active":
                for d in p.writable_domains:
                    out[d] = None
        return tuple(out) or None


DEFAULT_REGISTRY = ProfileRegistry()
