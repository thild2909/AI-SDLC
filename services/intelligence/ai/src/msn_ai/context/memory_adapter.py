"""MemoryRetriever adapter: Context Engine memory slot ← MemoryManager.retrieve (docs/07 §7 step 7).

The context engine hands the memory slot's token share; the manager applies `profile.token_budget_share` to the
total budget it receives, so the adapter scales the request back up — the memory slot ends up with exactly its share.
Only INJECT items are returned (shadow items are logged by the manager, never put into context).
`learning` items whose record lists `applicable_roles` are only given to those roles (msn_ai.learning.record).
"""
from __future__ import annotations

from msn_ai.core.vocabulary import Trust
from msn_ai.memory.manager import MemoryManager
from msn_ai.memory.types import MemoryActor, MemoryDomain, RetrievedMemory, RetrieveQuery

from .types import MemoryItemProvenance, MemoryRecall, RetrievedMemoryItem


def applies_to_actor(item: RetrievedMemory, actor: MemoryActor) -> bool:
    """False for a learning item restricted (content.applicable_roles non-empty) to roles other than the actor's."""
    if item.domain != MemoryDomain.LEARNING or not isinstance(item.content, dict):
        return True
    roles = item.content.get("applicable_roles")
    if not roles or not isinstance(roles, list):
        return True
    return actor.role.value in {str(x) for x in roles}


class ManagerMemoryRetriever:
    def __init__(self, manager: MemoryManager, *, task_type: str | None = None, zdr: bool = False) -> None:
        self.m = manager
        self.task_type = task_type
        self.zdr = zdr

    def retrieve(self, *, actor: MemoryActor, task_contract_ref: str, profile_id: str | None, query: str | None,
                 token_budget: int, as_of: str | None) -> MemoryRecall:
        # bare names / role defaults resolve to the Loop C-adopted profile version when one is active
        profile = self.m.resolve_profile(actor.tenant_id, actor.role, profile_id, self.task_type or "default")
        share = profile.token_budget_share or 1.0
        r = self.m.retrieve(RetrieveQuery(actor=actor, task_contract_ref=task_contract_ref, profile_id=profile.profile_id,
                                          query=query, token_budget=int(token_budget / share), as_of=as_of,
                                          zdr=self.zdr))
        items = [RetrievedMemoryItem(
            memory_id=i.memory_id, version=i.version, text=i.text,
            trust=Trust.UNTRUSTED if i.untrusted else i.trust_level, score=i.score, domain=i.domain.value,
            provenance=MemoryItemProvenance(
                created_by=i.provenance.created_by if i.provenance else None,
                agent_run_id=i.provenance.agent_run_id if i.provenance else None,
                task_id=i.provenance.task_id if i.provenance else None,
                method=i.provenance.method if i.provenance else None, evidence_ids=i.evidence_ids,
                source=f"{i.authoritative_source.kind}:{i.authoritative_source.ref}" if i.authoritative_source else None),
            valid_from=i.valid_from, lifecycle_status=i.lifecycle_status.value)
            for i in r.items if applies_to_actor(i, actor)]
        return MemoryRecall(items=items, abstained=r.abstained, retrieval_id=r.retrieval_id)
