"""LearningRecord — the structured content of a `learning` memory (docs/07 §8 "Experience → Knowledge → Skill").

A learning record is stored as an ordinary memory unit (domain `learning`, content = `LearningRecord.to_content()`), so
it inherits the whole memory lifecycle (candidate → observed → validated → approved; evidence; human approval;
instruction-like text never promotable; tenant isolation). `MemoryManager.write/update` validate any learning content
that carries `learning_kind` against this model (BAD_INPUT on mismatch).

The rendered `text` is a concise, declarative description of the lesson (what happened, why, what prevents it) — never
phrased as an instruction to the model, so the poisoning scanner (`msn_ai.core.safety.INSTRUCTION_PATTERNS`) does not
flag well-formed lessons, while instruction-like payloads smuggled into a field still are.
"""
from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from enum import StrEnum
from typing import Any, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from msn_ai.core.vocabulary import AgentRole, Trust
from msn_ai.memory.ids import hash_object
from msn_ai.memory.types import (
    EvidenceRefInput,
    InjectionMode,
    MemoryActor,
    MemoryDomain,
    MemoryForm,
    MemoryKind,
    MemoryScope,
    MemoryUnit,
    WriteInput,
)
from msn_ai.verification.types import FailureClass

SdlcDomain = Literal["business", "requirement", "product", "architecture", "design", "technical", "codebase", "data",
                     "testing", "security", "devops", "operational"]
LearningScope = Literal["project", "tenant"]

LEARNING_ID_RX = re.compile(r"^LEARN-[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")


class LearningKind(StrEnum):
    FAILURE = "failure"
    CORRECTION = "correction"
    SUCCESS = "success"
    EVALUATION = "evaluation"
    PATTERN = "pattern"
    TOOL_EXPERIENCE = "tool_experience"


#: Kinds whose `failure_type` is one of the 12 failure-attribution classes (docs/06 §6).
FAILURE_KINDS: frozenset[LearningKind] = frozenset({LearningKind.FAILURE, LearningKind.CORRECTION})


class ToolExperience(BaseModel):
    """Experience with one tool capability (e.g. `repo.search`, `shell.exec`)."""

    model_config = ConfigDict(extra="forbid")
    capability: str = Field(min_length=1, max_length=200)
    when_to_use: str | None = None
    when_not_to_use: str | None = None
    error_codes: list[str] = Field(default_factory=list)
    errors: int = Field(default=0, ge=0)
    denials: int = Field(default=0, ge=0)
    retries: int = Field(default=0, ge=0)
    fallback: str | None = None


class LearningRecord(BaseModel):
    """Structured lesson. Unknown keys are ignored on validation (consolidation keeps its pattern bookkeeping —
    `signature`, `episodes`, `counts` … — next to the record fields in the same content object)."""

    model_config = ConfigDict(extra="ignore", populate_by_name=True)

    learning_id: str | None = None
    learning_kind: LearningKind
    title: str = Field(min_length=1, max_length=300)
    failure_type: FailureClass | None = None
    root_cause: str | None = None
    lesson: str = Field(min_length=1, max_length=4000)
    correction: str | None = None
    prevention: str | None = None
    recommended_action: str | None = None
    applicable_roles: list[AgentRole] = Field(default_factory=list)
    applicable_paths: list[str] = Field(default_factory=list)
    tool: ToolExperience | None = None
    evidence_ids: list[str] = Field(default_factory=list)
    confidence: float = Field(default=0.5, ge=0, le=1)
    scope: LearningScope = "project"
    source_memory_ids: list[str] = Field(default_factory=list)
    sdlc_domain: SdlcDomain | None = None
    #: proposed by the LLM lesson proposer (never auto-promoted; a human validates it)
    llm_proposed: bool = False

    @field_validator("learning_id")
    @classmethod
    def _lid(cls, v: str | None) -> str | None:
        if v is not None and not LEARNING_ID_RX.match(v):
            raise ValueError("learning_id must look like LEARN-<id>")
        return v

    @field_validator("applicable_roles", mode="before")
    @classmethod
    def _roles(cls, v: Any) -> Any:
        if isinstance(v, str):
            v = [v]
        return list(dict.fromkeys(str(x).strip().lower() for x in v or [] if str(x).strip()))

    @field_validator("applicable_paths", "evidence_ids", "source_memory_ids", mode="before")
    @classmethod
    def _strs(cls, v: Any) -> Any:
        if isinstance(v, str):
            v = [v]
        return list(dict.fromkeys(str(x).strip() for x in v or [] if str(x).strip()))

    @model_validator(mode="after")
    def _kind_rules(self) -> Self:
        if self.learning_kind in FAILURE_KINDS and self.failure_type is None:
            self.failure_type = FailureClass.UNKNOWN
        if self.learning_kind == LearningKind.TOOL_EXPERIENCE and self.tool is None:
            raise ValueError("learning_kind 'tool_experience' requires `tool` (capability, when_to_use/when_not_to_use)")
        if self.learning_kind == LearningKind.CORRECTION and not (self.correction or self.recommended_action):
            raise ValueError("learning_kind 'correction' requires `correction` or `recommended_action`")
        return self

    # ------------------------------------------------------------------ identity / rendering
    def derived_id(self) -> str:
        """Stable id when none was given: hash of kind + title + root cause + roles."""
        h = hash_object({"k": self.learning_kind.value, "t": self.title.strip().lower(), "r": self.root_cause,
                         "roles": sorted(r.value for r in self.applicable_roles)})
        return f"LEARN-{h[:12].upper()}"

    @property
    def id(self) -> str:
        return self.learning_id or self.derived_id()

    def memory_kind(self) -> MemoryKind:
        k = self.learning_kind
        if k == LearningKind.FAILURE:
            return MemoryKind.CAUTION
        if k == LearningKind.PATTERN:
            return MemoryKind.CAUTION if self.failure_type is not None else MemoryKind.POSITIVE
        if k == LearningKind.TOOL_EXPERIENCE:
            return MemoryKind.CAUTION if self.tool and (self.tool.when_not_to_use or self.tool.errors
                                                        or self.tool.denials) else MemoryKind.POSITIVE
        return MemoryKind.POSITIVE  # correction / success / evaluation

    def render_text(self) -> str:
        """Declarative lesson text (what / why / prevention); no imperative phrasing added by the renderer."""
        head = f"Lesson {self.id} ({self.learning_kind.value}"
        head += f", {self.failure_type.value})" if self.failure_type else ")"
        parts = [f"{head}: {_clip(self.title, 300)}."]
        if self.root_cause:
            parts.append(f"Root cause: {_clip(self.root_cause)}.")
        parts.append(f"Lesson: {_clip(self.lesson, 1200)}.")
        if self.correction:
            parts.append(f"Correction that worked: {_clip(self.correction)}.")
        if self.prevention:
            parts.append(f"Prevention: {_clip(self.prevention)}.")
        if self.recommended_action:
            parts.append(f"Recommended action: {_clip(self.recommended_action)}.")
        if self.tool:
            t = self.tool
            parts.append(f"Tool {t.capability}"
                         + (f" is suited to: {_clip(t.when_to_use)}" if t.when_to_use else "")
                         + (f"; not suited to: {_clip(t.when_not_to_use)}" if t.when_not_to_use else "")
                         + (f"; fallback that worked: {t.fallback}" if t.fallback else "") + ".")
        if self.applicable_roles:
            parts.append(f"Applies to roles: {', '.join(r.value for r in self.applicable_roles)}.")
        if self.applicable_paths:
            parts.append(f"Applies to paths: {', '.join(self.applicable_paths[:8])}.")
        return " ".join(parts)

    def to_content(self) -> dict[str, Any]:
        d = self.model_dump(mode="json", exclude_none=True)
        d["learning_id"] = self.id
        return d

    def subject(self) -> str:
        return f"learning:{self.id}"

    def to_write_input(
        self, actor: MemoryActor, *, idempotency_key: str | None = None,
        evidence_refs: Sequence[str | EvidenceRefInput] | None = None, scope: MemoryScope | None = None,
        form: MemoryForm = MemoryForm.SEMANTIC, source_trust: Trust | None = None, extractor: str | None = None,
        injection_mode: InjectionMode | None = None, task_id: str | None = None, run_tenants: list[str] | None = None,
        subject: str | None = None, extra_content: Mapping[str, Any] | None = None,
    ) -> WriteInput:
        """Memory write for this record: domain `learning`, content = record dict, text = rendered lesson."""
        sc = scope or (MemoryScope.TENANT if self.scope == "tenant" or not actor.project_id else MemoryScope.PROJECT)
        ev: list[str | EvidenceRefInput] = list(evidence_refs) if evidence_refs is not None else \
            [EvidenceRefInput(evidence_id=e, source_kind="our_run") for e in self.evidence_ids]
        content = {**(dict(extra_content) if extra_content else {}), **self.to_content()}
        content["scope"] = "tenant" if sc == MemoryScope.TENANT else "project"
        return WriteInput(
            actor=actor, idempotency_key=idempotency_key or f"learning:{self.id}:{hash_object(content)[:16]}",
            form=form, domain=MemoryDomain.LEARNING, scope=sc, subject=subject or self.subject(), content=content,
            text=self.render_text(), kind=self.memory_kind(), evidence_refs=ev, source_trust=source_trust,
            confidence=self.confidence, task_id=task_id, extractor=extractor, injection_mode=injection_mode,
            run_tenants=run_tenants)


def _clip(s: str | None, n: int = 600) -> str:
    t = " ".join((s or "").split()).rstrip(".")
    return t if len(t) <= n else t[: n - 1].rstrip() + "…"


def is_learning_content(content: Any) -> bool:
    return isinstance(content, dict) and "learning_kind" in content


def validate_learning_content(content: Any) -> LearningRecord:
    """Parse learning content (raises pydantic.ValidationError on invalid records)."""
    return LearningRecord.model_validate(content)


def from_memory(unit: MemoryUnit | Any) -> LearningRecord | None:
    """LearningRecord of a learning memory (None when the content is not a structured record)."""
    content = getattr(unit, "content", None)
    if getattr(unit, "domain", None) != MemoryDomain.LEARNING or not isinstance(content, dict) \
            or "learning_kind" not in content:
        return None
    data = dict(content)
    data.setdefault("source_memory_ids", [])
    try:
        rec = LearningRecord.model_validate(data)
    except ValueError:
        return None
    if getattr(unit, "evidence", None) and not rec.evidence_ids:
        rec = rec.model_copy(update={"evidence_ids": [e.evidence_id for e in unit.evidence if not e.withdrawn_at]})
    return rec


def applies_to_role(content: Any, role: AgentRole | str) -> bool:
    """True when a learning content has no role restriction or lists `role` in `applicable_roles`."""
    if not isinstance(content, dict):
        return True
    roles = content.get("applicable_roles")
    if not roles or not isinstance(roles, list):
        return True
    r = role.value if isinstance(role, AgentRole) else str(role)
    return r in {str(x) for x in roles}


__all__ = ["FAILURE_KINDS", "LearningKind", "LearningRecord", "LearningScope", "SdlcDomain", "ToolExperience",
           "applies_to_role", "from_memory", "is_learning_content", "validate_learning_content"]
