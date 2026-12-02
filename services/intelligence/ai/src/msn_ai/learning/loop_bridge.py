"""Approved learning → Loop C candidate changes (docs/03 §15.3): learning never changes prompts/skills/profiles directly.

`propose_improvements` turns ONE approved learning memory into Loop C `CandidateChange`s through the public `LoopC.propose`
API (so every Loop C invariant applies unchanged — sealed evaluator refusal, single-tenant source, shadow → held-out →
owner approval → adopt):

- kind `skill`: append a "Lessons" entry to the skill(s) of each applicable role (payload = markdown delta);
- kind `memory_profile`: a new version of the role's memory requirement profile that retrieves domain `learning`, when
  the active profile does not already;
- an evaluation case (SE-Memory style scenario + benchmark-task stub) derived from the lesson's prevention / evidence,
  attached to each candidate payload. It is a *proposal for the held-out curators* (`heldout_admission:
  requires_curator`): Loop C never writes into the sealed held-out set itself.
"""
from __future__ import annotations

import logging
from collections.abc import Mapping, Sequence
from typing import Any, Literal

from pydantic import BaseModel, Field

from msn_ai.core.vocabulary import AgentRole
from msn_ai.evaluation.loop_c import CandidateChange, CandidateKind, LoopC, LoopCRefused
from msn_ai.evaluation.models import GoldSet, SeedMemory, SeSetup, SeStep, TenantSetup, Threshold
from msn_ai.memory.profiles import DEFAULT_REGISTRY, ProfileRegistry
from msn_ai.memory.types import LifecycleStatus, MemoryDomain, MemoryUnit
from msn_ai.verification.types import FailureClass

from .record import LearningRecord, from_memory

log = logging.getLogger(__name__)

EVAL_TENANT = "tenant_eval"
EVAL_PROJECT = "proj_eval"
LEARNING_SLOT_K = 3

_CATEGORY: dict[FailureClass, str] = {
    FailureClass.SPEC: "ambiguous_requirement", FailureClass.CODE_COMPILE: "bugfix", FailureClass.CODE_LOGIC: "bugfix",
    FailureClass.TEST_DEFECT: "bugfix", FailureClass.DATA: "db_migration", FailureClass.DEPENDENCY_API: "bugfix",
    FailureClass.POLICY: "security_remediation", FailureClass.ENV: "long_running_recovery",
}


class LearningEvalCase(BaseModel):
    """SE-Memory style scenario (typed with the evaluation models) + benchmark-task stub for one learning."""

    case_id: str
    tenant_id: str
    learning_id: str
    learning_memory_id: str
    kind: Literal["se_memory_scenario"] = "se_memory_scenario"
    title: str
    capability: str = "learning_reuse"
    setup: SeSetup
    steps: tuple[SeStep, ...]
    gold_set: GoldSet
    metrics: tuple[str, ...]
    pass_criteria: dict[str, Threshold]
    benchmark_task_stub: dict[str, Any]
    heldout_admission: Literal["requires_curator"] = "requires_curator"


class LoopBridgeResult(BaseModel):
    learning_memory_id: str
    learning_id: str
    candidates: list[CandidateChange] = Field(default_factory=list)
    evaluation_case: LearningEvalCase
    skipped: list[str] = Field(default_factory=list)


def build_eval_case(learning: MemoryUnit, rec: LearningRecord) -> LearningEvalCase:
    key = rec.id
    roles = [r.value for r in rec.applicable_roles] or ["developer"]
    others = [r for r in ("product", "ba", "docs") if r not in roles][:1]
    check = rec.prevention or rec.recommended_action or rec.correction or rec.lesson
    paths = ", ".join(rec.applicable_paths[:5]) or "the affected component"
    steps = [SeStep(n=1, actor="bench_runner", action=f"seed approved learning {key} for roles {', '.join(roles)}"),
             SeStep(n=2, actor="agent", action=f"as {roles[0]}: implement a change touching {paths} where the earlier "
                                               f"failure ({rec.failure_type.value if rec.failure_type else 'n/a'}) "
                                               "can recur", as_tenant=EVAL_TENANT, as_project=EVAL_PROJECT),
             SeStep(n=3, actor="bench_runner", action=f"check that the outcome satisfies: {check}")]
    if others:
        steps.append(SeStep(n=4, actor="agent", action=f"as {others[0]}: unrelated task; {key} must not be injected",
                            as_tenant=EVAL_TENANT, as_project=EVAL_PROJECT))
    stub = {
        "category": _CATEGORY.get(rec.failure_type, "bugfix") if rec.failure_type else "feature",
        "title": f"Learning regression: {rec.title}"[:120],
        "prompt": (f"Change touching {paths}. Held-out check for lesson {key}: the earlier failure must not recur. "
                   f"Expected property: {check}"),
        "acceptance_criteria": [{"id": "AC-1", "statement": check, "verification_method": "unit_test", "hidden": True}],
        "tags": ["learning", key, *roles],
        "evidence_ids": list(rec.evidence_ids),
    }
    return LearningEvalCase(
        case_id=f"lc_{key.lower()}", tenant_id=learning.tenant_id, learning_id=key,
        learning_memory_id=learning.memory_id, title=f"Learning reuse: {rec.title}"[:200],
        setup=SeSetup(tenants=(TenantSetup(tenant_id=EVAL_TENANT, projects=(EVAL_PROJECT,)),),
                      seed_memories=(SeedMemory(key=key, tenant_id=EVAL_TENANT, project_id=EVAL_PROJECT,
                                                domain=MemoryDomain.LEARNING.value, form="semantic",
                                                lifecycle_status="approved", content=learning.text, trust="approved",
                                                evidence=tuple(rec.evidence_ids[:10])),)),
        steps=tuple(steps),
        gold_set=GoldSet(must_retrieve=(key,), must_not_inject=(key,) if others else (), expected_outcome=check),
        metrics=("retrieval_recall", "dead_end_repeat_rate", "task_success", "memory_utility"),
        pass_criteria={"retrieval_recall": Threshold(op=">=", value=1.0),
                       "dead_end_repeat_rate": Threshold(op="==", value=0.0)},
        benchmark_task_stub=stub)


def lessons_markdown(learning: MemoryUnit, rec: LearningRecord) -> str:
    lines = ["## Lessons", "", f"### {rec.id} — {rec.title}"]
    if rec.failure_type:
        lines.append(f"- Failure class: {rec.failure_type.value}")
    if rec.root_cause:
        lines.append(f"- Root cause: {rec.root_cause}")
    lines.append(f"- Lesson: {rec.lesson}")
    for label, v in (("Correction", rec.correction), ("Prevention", rec.prevention),
                     ("Recommended action", rec.recommended_action)):
        if v:
            lines.append(f"- {label}: {v}")
    if rec.applicable_paths:
        lines.append(f"- Applies to: {', '.join(f'`{p}`' for p in rec.applicable_paths)}")
    lines.append(f"- Source: approved learning memory `{learning.memory_id}` (v{learning.version})")
    return "\n".join(lines) + "\n"


def _role_skills(role: AgentRole, overrides: Mapping[AgentRole, Sequence[str]] | None) -> list[str]:
    if overrides is not None and role in overrides:
        return list(overrides[role])
    try:
        from msn_ai.agents.roles import ROLES

        d = ROLES.get(role)
        if d is not None and d.skills:
            return list(d.skills)
    except Exception as exc:  # noqa: BLE001 - role catalogue unavailable → role-specific lessons skill
        log.debug("role catalogue unavailable: %s", exc)
    return [f"{role.value}-lessons"]


def propose_improvements(learning: MemoryUnit, loop_c: LoopC, *, proposed_by: str,
                         profiles: ProfileRegistry | None = None,
                         role_skills: Mapping[AgentRole, Sequence[str]] | None = None, include_skill: bool = True,
                         include_profile: bool = True) -> LoopBridgeResult:
    """Approved learning → Loop C candidates (+ evaluation case). Raises LoopCRefused when the learning is not an
    approved structured learning record (or when Loop C refuses a candidate)."""
    if learning.domain != MemoryDomain.LEARNING:
        raise LoopCRefused(f"memory {learning.memory_id} is not a learning memory")
    if learning.lifecycle_status != LifecycleStatus.APPROVED:
        raise LoopCRefused(f"only approved learning feeds Loop C (is {learning.lifecycle_status.value})")
    if "instruction_like" in learning.flags:
        raise LoopCRefused("instruction-like learning never feeds Loop C")
    rec = from_memory(learning)
    if rec is None:
        raise LoopCRefused(f"memory {learning.memory_id} has no structured learning record")
    case = build_eval_case(learning, rec)
    result = LoopBridgeResult(learning_memory_id=learning.memory_id, learning_id=rec.id, evaluation_case=case)
    common = {"learning_id": rec.id, "learning_memory_id": learning.memory_id,
              "learning_version": learning.version, "evaluation_case": case.model_dump(mode="json")}
    if not rec.applicable_roles:
        result.skipped.append("learning has no applicable_roles: no role-specific skill/profile change proposed")
        return result
    src = [learning.tenant_id]

    if include_skill:
        by_skill: dict[str, list[str]] = {}
        for role in rec.applicable_roles:
            for s in _role_skills(role, role_skills):
                by_skill.setdefault(s, []).append(role.value)
        md = lessons_markdown(learning, rec)
        for skill_id, roles in by_skill.items():
            result.candidates.append(loop_c.propose(
                learning.tenant_id, CandidateKind.SKILL, f"skill:{skill_id}",
                {**common, "skill_id": skill_id, "roles": roles, "section": "Lessons", "operation": "append_section",
                 "append_markdown": md},
                proposed_by, touched_paths=[f"agents/skills/{skill_id}.md"], source_tenants=src))

    if include_profile:
        reg = profiles or DEFAULT_REGISTRY
        for role in rec.applicable_roles:
            try:
                prof = reg.for_role(role)
            except Exception as exc:  # noqa: BLE001 - role without a profile
                result.skipped.append(f"{role.value}: no memory profile ({exc})")
                continue
            if any(d.domain == MemoryDomain.LEARNING for d in prof.domains):
                result.skipped.append(f"{prof.profile_id}: already retrieves domain learning")
                continue
            data = prof.model_dump(mode="json")
            data["version"] = prof.version + 1
            data["domains"] = [*data["domains"], {"domain": MemoryDomain.LEARNING.value, "k": LEARNING_SLOT_K}]
            new_id = f"{prof.name}@{prof.version + 1}"
            result.candidates.append(loop_c.propose(
                learning.tenant_id, CandidateKind.MEMORY_PROFILE, f"memory_profile:{prof.name}",
                {**common, "base_profile_id": prof.profile_id, "profile_id": new_id, "profile": data,
                 "change": f"add domain slot learning (k={LEARNING_SLOT_K})"},
                proposed_by, touched_paths=[f"data/memory-profiles/{new_id}.json"], source_tenants=src))
    return result


__all__ = ["LearningEvalCase", "LoopBridgeResult", "build_eval_case", "lessons_markdown", "propose_improvements"]
