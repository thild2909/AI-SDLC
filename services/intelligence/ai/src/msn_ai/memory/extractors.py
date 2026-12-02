"""Rule extractors (docs/07 §6 step 2 Extraction): deterministic, no free LLM summarisation. Each turns a captured task
episode into WriteInputs tagged with the extractor id, so the manager creates them as `observed` (trust `system`).

Extractors: task-episode, failure-signature, ADR parser (decision + rejected options → negative), config diff,
human intervention, success pattern (role + task type + touched areas, clustered by consolidation), tool experience
(`learning` records of kind tool_experience from the episode's tool calls). Capture is invoked by the harness at `task.end` (MemoryService.CaptureTaskEnd).
"""
from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field

from msn_ai.core.vocabulary import AgentRole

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


class ToolCall(BaseModel):
    """One tool call of the episode (capability-level summary, never raw tool output)."""

    model_config = ConfigDict(extra="ignore")
    capability: str
    #: ok | error | denied (derived from `ok` / `denied` / `error_code` when absent)
    status: Literal["ok", "error", "denied"] | None = None
    ok: bool | None = None
    denied: bool = False
    error_code: str | None = None
    retries: int = 0
    #: capability this call replaced after it failed (the harness' fallback bookkeeping)
    fallback_for: str | None = None
    #: what the call was for (e.g. "search code", "run tests") — lets a fallback be matched without `fallback_for`
    intent: str | None = None

    @property
    def outcome(self) -> Literal["ok", "error", "denied"]:
        if self.status is not None:
            return self.status
        if self.denied or (self.error_code or "").upper() in ("PERMISSION_DENIED", "POLICY_DENY"):
            return "denied"
        if self.ok is False or self.error_code:
            return "error"
        return "ok"


class TaskEpisode(BaseModel):
    """What the harness hands over at task end (all references to raw artefacts, never the artefacts themselves)."""

    model_config = ConfigDict(extra="ignore")
    #: the agent role that did the work (the capturing principal is usually the harness/orchestrator)
    role: str | None = None
    task_type: str | None = None
    touched_paths: list[str] = Field(default_factory=list)
    tool_calls: list[ToolCall] = Field(default_factory=list)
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


def _episode_role(ep: TaskEpisode) -> AgentRole | None:
    if not ep.role:
        return None
    try:
        return AgentRole(ep.role.strip().lower().removeprefix("agent_role_"))
    except ValueError:
        return None


def episode_areas(ep: TaskEpisode, depth: int = 2, limit: int = 5) -> list[str]:
    """Touched areas: the first `depth` directory segments of each touched path, plus declared components."""
    areas: dict[str, None] = {}
    for p in ep.touched_paths:
        segs = [s for s in p.replace("\\", "/").split("/") if s and s != "."]
        dirs = segs[:-1] if len(segs) > 1 else segs
        if dirs:
            areas["/".join(dirs[:depth])] = None
    for c in ep.components:
        areas[c] = None
    return sorted(areas)[:limit]


SUCCESS_EPISODE_KIND = "success_pattern"


class SuccessPatternExtractor:
    """Successful task episodes with evidence → episodic `task` memory tagged outcome=success with a signature of
    role + task type + touched areas, so consolidation can cluster recurring successes into `success` learnings."""

    id = "success-pattern@1"

    def extract(self, actor: MemoryActor, ep: TaskEpisode) -> list[WriteInput]:
        role = _episode_role(ep)
        if ep.outcome != "success" or not ep.evidence_ids or role is None:
            return []
        areas = episode_areas(ep)
        task_type = ep.task_type or "default"
        signature = normalize_signature(f"success {role.value} {task_type} {' '.join(areas)}") or f"success {role.value}"
        return [WriteInput(
            actor=actor, idempotency_key=f"{self.id}:{ep.task_id}", form=MemoryForm.EPISODIC, domain=MemoryDomain.TASK,
            scope=MemoryScope.PROJECT if actor.project_id else MemoryScope.TENANT, subject=f"success:{signature}"[:200],
            content={"signature": signature, "episode_kind": SUCCESS_EPISODE_KIND, "outcome": "success",
                     "role": role.value, "task_type": task_type, "areas": areas, "touched_paths": ep.touched_paths[:20],
                     "task_id": ep.task_id, "summary": ep.summary},
            text=f"Successful {role.value} {task_type} task {ep.task_id}"
                 + (f" in {', '.join(areas)}" if areas else "") + (f": {ep.summary}" if ep.summary else ""),
            kind=MemoryKind.POSITIVE, evidence_refs=_ev(ep), task_id=ep.task_id, extractor=self.id,
            run_tenants=ep.touched_tenants)]


class ToolExperienceExtractor:
    """Tool calls of the episode → `learning` records of kind `tool_experience`:
    - a capability failed (error, not a denial) and a different capability then succeeded for it (`fallback_for` or
      same `intent`) → the failing capability is not suited to that use, the fallback worked;
    - a capability errored repeatedly (errors + retries ≥ `repeat_threshold`) → caution;
    - a capability was denied by policy → recorded as not usable for the role (a denial is final: never recorded as a
      fallback lesson, so learning can never teach a way around a denial).
    Record content carries no task-specific evidence ids, so identical experiences from later tasks deduplicate onto
    the same memory and only add evidence (support)."""

    id = "tool-experience@1"

    def __init__(self, repeat_threshold: int = 2) -> None:
        self.repeat_threshold = repeat_threshold

    def extract(self, actor: MemoryActor, ep: TaskEpisode) -> list[WriteInput]:
        if not ep.tool_calls or not ep.evidence_ids:
            return []
        from msn_ai.learning.record import LearningKind, LearningRecord, ToolExperience

        role = _episode_role(ep)
        roles = [role] if role else []
        calls = ep.tool_calls
        stats: dict[str, dict[str, Any]] = {}
        for c in calls:
            s = stats.setdefault(c.capability, {"errors": 0, "denials": 0, "retries": 0, "codes": []})
            s["retries"] += max(0, c.retries)
            if c.outcome == "error":
                s["errors"] += 1
            elif c.outcome == "denied":
                s["denials"] += 1
            if c.error_code and c.error_code not in s["codes"]:
                s["codes"].append(c.error_code)
        lessons: dict[str, Any] = {}
        for i, c in enumerate(calls):
            if c.outcome != "error" or c.capability in lessons:
                continue
            fb = next((d for d in calls[i + 1:] if d.outcome == "ok" and d.capability != c.capability
                       and (d.fallback_for == c.capability
                            or (d.fallback_for is None and c.intent and d.intent == c.intent))), None)
            if fb is None:
                continue
            s = stats[c.capability]
            use = c.intent or fb.intent or "this kind of call"
            lessons[c.capability] = LearningRecord(
                learning_kind=LearningKind.TOOL_EXPERIENCE, title=f"{c.capability} failed; {fb.capability} worked",
                lesson=f"For {use}, {c.capability} failed ({', '.join(s['codes']) or 'error'}) and "
                       f"{fb.capability} succeeded as the fallback",
                recommended_action=f"{fb.capability} is the working alternative for {use}",
                tool=ToolExperience(capability=c.capability, when_not_to_use=use, error_codes=s["codes"],
                                    errors=s["errors"], retries=s["retries"], fallback=fb.capability),
                applicable_roles=roles, confidence=0.5)
        for cap, s in stats.items():
            if cap in lessons:
                continue
            if s["denials"]:
                lessons[cap] = LearningRecord(
                    learning_kind=LearningKind.TOOL_EXPERIENCE, title=f"{cap} denied by policy",
                    lesson=f"{cap} was denied by policy" + (f" for role {role.value}" if role else "")
                           + "; a denial is final and has no fallback",
                    tool=ToolExperience(capability=cap, when_not_to_use="calls the policy denies for this role",
                                        error_codes=s["codes"], denials=s["denials"]),
                    applicable_roles=roles, confidence=0.6)
            elif s["errors"] + s["retries"] >= self.repeat_threshold and s["errors"]:
                lessons[cap] = LearningRecord(
                    learning_kind=LearningKind.TOOL_EXPERIENCE, title=f"{cap} errored repeatedly",
                    lesson=f"{cap} errored {s['errors']} time(s) with {s['retries']} retr(ies) in one task "
                           f"({', '.join(s['codes']) or 'error'})",
                    tool=ToolExperience(capability=cap, when_not_to_use="repeated calls after the same error",
                                        error_codes=s["codes"], errors=s["errors"], retries=s["retries"]),
                    applicable_roles=roles, confidence=0.4)
        scope = MemoryScope.PROJECT if actor.project_id else MemoryScope.TENANT
        return [rec.to_write_input(
            actor, idempotency_key=f"{self.id}:{ep.task_id}:{cap}", evidence_refs=_ev(ep), scope=scope,
            extractor=self.id, task_id=ep.task_id, run_tenants=ep.touched_tenants,
            subject=f"tool:{cap}:{'+'.join(r.value for r in roles) or 'any'}"[:200])
            for cap, rec in lessons.items()]


DEFAULT_EXTRACTORS: tuple[RuleExtractor, ...] = (TaskEpisodeExtractor(), FailureSignatureExtractor(), AdrExtractor(),
                                                 ConfigDiffExtractor(), InterventionExtractor(),
                                                 SuccessPatternExtractor(), ToolExperienceExtractor())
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
