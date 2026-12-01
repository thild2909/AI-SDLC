"""Review feedback → Memory Engine (existing capture API `MemoryManager.write`).

A finding a human rejected (with a reason) becomes a candidate memory in the NEGATIVE domain ("what not to flag here")
scoped to the project, subject `review:rule:<rule_id>`, with the reason as text. The memory lifecycle (admission,
validation, forgetting) applies as for every memory; nothing is approved automatically. The reason is human-written
text — stored as data with `internal` source trust.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from msn_ai.core.vocabulary import AgentRole, Trust


@dataclass(frozen=True)
class FindingFeedback:
    tenant_id: str
    project_id: str
    finding_id: str
    change_set_id: str
    rule_id: str
    category: str
    severity: str
    file: str
    title: str
    reason: str
    decided_by: str


def capture_review_feedback(manager: Any, fb: FindingFeedback) -> Any:
    from msn_ai.memory import MemoryActor, MemoryDomain, MemoryForm, MemoryScope, WriteInput

    if not fb.reason.strip():
        raise ValueError("a rejection reason is required")
    actor = MemoryActor(tenant_id=fb.tenant_id, project_id=fb.project_id or None, principal=fb.decided_by or "human:unknown", role=AgentRole.REVIEWER)
    text = (f"Code review feedback: the finding '{fb.title[:200]}' (rule {fb.rule_id}, {fb.category}/{fb.severity}) on {fb.file} "
            f"was rejected by a reviewer. Reason: {fb.reason.strip()[:1500]}")
    return manager.write(WriteInput(
        actor=actor, idempotency_key=f"review-feedback:{fb.finding_id}", form=MemoryForm.SEMANTIC, domain=MemoryDomain.NEGATIVE,
        scope=MemoryScope.PROJECT if fb.project_id else MemoryScope.TENANT, subject=f"review:rule:{fb.rule_id}", text=text,
        content={"kind": "review_feedback", "finding_id": fb.finding_id, "change_set_id": fb.change_set_id, "rule_id": fb.rule_id,
                 "category": fb.category, "severity": fb.severity, "file": fb.file, "reason": fb.reason.strip()[:1500], "decided_by": fb.decided_by},
        source_trust=Trust.INTERNAL, confidence=0.6,
    ))
