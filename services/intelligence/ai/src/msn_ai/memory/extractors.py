"""Rule extractors (docs/07 §6 step 2 Extraction): deterministic, no free LLM summarisation. Each turns a captured task
episode into WriteInputs tagged with the extractor id, so the manager creates them as `observed` (trust `system`).

Extractors: task-episode, failure-signature, ADR parser (decision + rejected options → negative), config diff,
human intervention. Capture is invoked by the harness at `task.end` (MemoryService.CaptureTaskEnd).
"""
from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field

from .consolidation import normalize_signature
from .errors import MemoryError
from .manager import MemoryManager
from .types import (
    EvidenceRefInput,
    MemoryActor,
    MemoryDomain,
    MemoryForm,
    MemoryKind,
    MemoryScope,
    SourceRef,
    WriteInput,
)


class DecisionRecord(BaseModel):
    model_config = ConfigDict(extra="ignore")
    adr_id: str
    title: str
    decision: str
    rejected: list[str] = Field(default_factory=list)
    rationale: str | None = None


class ConfigChange(BaseModel):
    model_config = ConfigDict(extra="ignore")
    path: str
    key: str
    before: Any = None
    after: Any = None
    domain: Literal["repository", "environment"] = "repository"


class Intervention(BaseModel):
    model_config = ConfigDict(extra="ignore")
    by: str
    note: str


class TaskEpisode(BaseModel):
    """What the harness hands over at task end (all references to raw artefacts, never the artefacts themselves)."""

    model_config = ConfigDict(extra="ignore")
    task_id: str
    outcome: Literal["success", "failure"]
    evidence_ids: list[str] = Field(default_factory=list)
    summary: str | None = None
    trace_ref: str | None = None
    components: list[str] = Field(default_factory=list)
    error: str | None = None
    root_cause: str | None = None
    fix: str | None = None
    decisions: list[DecisionRecord] = Field(default_factory=list)
    config_changes: list[ConfigChange] = Field(default_factory=list)
    interventions: list[Intervention] = Field(default_factory=list)
    touched_tenants: list[str] | None = None


class RuleExtractor(Protocol):
    @property
    def id(self) -> str: ...

    def extract(self, actor: MemoryActor, ep: TaskEpisode) -> list[WriteInput]: ...


def _ev(ep: TaskEpisode) -> list[str | EvidenceRefInput]:
    return [EvidenceRefInput(evidence_id=e, source_kind="our_run") for e in ep.evidence_ids]


class TaskEpisodeExtractor:
    id = "task-episode@1"

    def extract(self, actor: MemoryActor, ep: TaskEpisode) -> list[WriteInput]:
        if not ep.evidence_ids:
            return []
        return [WriteInput(
            actor=actor, idempotency_key=f"{self.id}:{ep.task_id}", form=MemoryForm.EPISODIC, domain=MemoryDomain.TASK,
            scope=MemoryScope.PROJECT if actor.project_id else MemoryScope.TENANT, subject=f"task:{ep.task_id}",
            content={"task_id": ep.task_id, "outcome": ep.outcome, "summary": ep.summary, "trace_ref": ep.trace_ref,
                     "components": ep.components},
            text=f"Task {ep.task_id} ended with {ep.outcome}" + (f": {ep.summary}" if ep.summary else ""),
            kind=MemoryKind.POSITIVE if ep.outcome == "success" else MemoryKind.NEGATIVE,
            evidence_refs=_ev(ep), task_id=ep.task_id, extractor=self.id, run_tenants=ep.touched_tenants)]


class FailureSignatureExtractor:
    id = "failure-signature@1"

    def extract(self, actor: MemoryActor, ep: TaskEpisode) -> list[WriteInput]:
        if not ep.error or not ep.evidence_ids:
            return []
        sig = normalize_signature(ep.error) or ep.error.lower()
        fixed = ep.outcome == "success" and bool(ep.fix)
        return [WriteInput(
            actor=actor, idempotency_key=f"{self.id}:{ep.task_id}:{sig}", form=MemoryForm.EPISODIC,
            domain=MemoryDomain.FAILURE, scope=MemoryScope.PROJECT if actor.project_id else MemoryScope.TENANT,
            subject=f"failure:{sig}"[:200],
            content={"signature": ep.error, "root_cause": ep.root_cause, "fix": ep.fix, "components": ep.components,
                     "outcome": ep.outcome},
            cue=ep.error, action=ep.fix if fixed else None, kind=MemoryKind.POSITIVE if fixed else MemoryKind.CAUTION,
            evidence_refs=_ev(ep), task_id=ep.task_id, extractor=self.id, run_tenants=ep.touched_tenants)]


class AdrExtractor:
    id = "adr-parser@1"

    def extract(self, actor: MemoryActor, ep: TaskEpisode) -> list[WriteInput]:
        out: list[WriteInput] = []
        scope = MemoryScope.PROJECT if actor.project_id else MemoryScope.TENANT
        for d in ep.decisions:
            src = SourceRef(kind="adr", ref=d.adr_id)
            out.append(WriteInput(
                actor=actor, idempotency_key=f"{self.id}:{d.adr_id}", form=MemoryForm.SEMANTIC,
                domain=MemoryDomain.DECISION, scope=scope, subject=f"adr.{d.adr_id.lower()}",
                content={"adr_id": d.adr_id, "title": d.title, "decision": d.decision, "rejected": d.rejected,
                         "rationale": d.rationale},
                text=f"{d.adr_id}: {d.title}. Decision: {d.decision}", evidence_refs=_ev(ep), task_id=ep.task_id,
                authoritative_source=src, extractor=self.id, run_tenants=ep.touched_tenants))
            for opt in d.rejected:
                out.append(WriteInput(
                    actor=actor, idempotency_key=f"{self.id}:{d.adr_id}:rejected:{opt}", form=MemoryForm.SEMANTIC,
                    domain=MemoryDomain.NEGATIVE, scope=scope, subject=f"rejected:{normalize_signature(opt) or opt}",
                    content={"option": opt, "verdict": "rejected", "adr_id": d.adr_id, "reason": d.rationale},
                    text=f"Rejected option: {opt} ({d.adr_id}). Do not re-propose without new evidence.",
                    kind=MemoryKind.NEGATIVE, evidence_refs=_ev(ep), task_id=ep.task_id, authoritative_source=src,
                    extractor=self.id, run_tenants=ep.touched_tenants))
        return out


class ConfigDiffExtractor:
    id = "config-diff@1"

    def extract(self, actor: MemoryActor, ep: TaskEpisode) -> list[WriteInput]:
        scope = MemoryScope.PROJECT if actor.project_id else MemoryScope.TENANT
        return [WriteInput(
            actor=actor, idempotency_key=f"{self.id}:{ep.task_id}:{c.path}:{c.key}", form=MemoryForm.SEMANTIC,
            domain=MemoryDomain(c.domain), scope=scope, subject=c.key,
            content={"value": c.after, "previous": c.before, "path": c.path},
            text=f"{c.key} = {c.after!r} (was {c.before!r}; {c.path})", evidence_refs=_ev(ep), task_id=ep.task_id,
            authoritative_source=SourceRef(kind="config", ref=c.path, key=c.key), extractor=self.id,
            run_tenants=ep.touched_tenants) for c in ep.config_changes]


class InterventionExtractor:
    id = "intervention@1"

    def extract(self, actor: MemoryActor, ep: TaskEpisode) -> list[WriteInput]:
        scope = MemoryScope.PROJECT if actor.project_id else MemoryScope.TENANT
        return [WriteInput(
            actor=actor, idempotency_key=f"{self.id}:{ep.task_id}:{n}", form=MemoryForm.EPISODIC,
            domain=MemoryDomain.PREFERENCE, scope=scope, subject=f"intervention:{ep.task_id}:{n}",
            content={"by": iv.by, "note": iv.note}, text=f"Intervention by {iv.by}: {iv.note}",
            evidence_refs=[*_ev(ep), EvidenceRefInput(evidence_id=f"intervention:{ep.task_id}:{n}",
                                                      source_kind="human_review")],
            task_id=ep.task_id, extractor=self.id, run_tenants=ep.touched_tenants)
            for n, iv in enumerate(ep.interventions)]


DEFAULT_EXTRACTORS: tuple[RuleExtractor, ...] = (TaskEpisodeExtractor(), FailureSignatureExtractor(), AdrExtractor(),
                                                 ConfigDiffExtractor(), InterventionExtractor())
DEFAULT_EXTRACTOR_IDS: tuple[str, ...] = tuple(e.id for e in DEFAULT_EXTRACTORS)


class CaptureResult(BaseModel):
    model_config = ConfigDict(extra="forbid")
    candidate_ids: list[str]
    skipped: list[str]


def capture_task_end(manager: MemoryManager, actor: MemoryActor, ep: TaskEpisode,
                     extractors: Sequence[RuleExtractor] = DEFAULT_EXTRACTORS) -> CaptureResult:
    """Run rule extractors over a task episode. Multi-tenant runs create nothing (raises MULTI_TENANT_RUN); writes the
    actor's role may not perform are skipped and reported, not escalated."""
    ids: list[str] = []
    skipped: list[str] = []
    for ex in extractors:
        for w in ex.extract(actor, ep):
            try:
                ids.append(manager.write(w).memory_id)
            except MemoryError as e:
                if e.reason in ("MULTI_TENANT_RUN", "SECRET_DETECTED"):
                    raise
                skipped.append(f"{ex.id}:{w.subject}:{e.reason}")
    return CaptureResult(candidate_ids=list(dict.fromkeys(ids)), skipped=skipped)
