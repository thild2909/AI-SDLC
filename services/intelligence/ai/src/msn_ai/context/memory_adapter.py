"""MemoryRetriever adapter: Context Engine memory slot ← MemoryManager.retrieve (docs/07 §7 step 7).

The context engine hands the memory slot's token share; the manager applies `profile.token_budget_share` to the
total budget it receives, so the adapter scales the request back up — the memory slot ends up with exactly its share.
Only INJECT items are returned (shadow items are logged by the manager, never put into context).
"""
from __future__ import annotations

from msn_ai.core.vocabulary import Trust
from msn_ai.memory.manager import MemoryManager
from msn_ai.memory.types import MemoryActor, RetrieveQuery

from .types import MemoryItemProvenance, MemoryRecall, RetrievedMemoryItem


class ManagerMemoryRetriever:
    def __init__(self, manager: MemoryManager, *, task_type: str | None = None, zdr: bool = False) -> None:
        self.m = manager
        self.task_type = task_type
        self.zdr = zdr

    def retrieve(self, *, actor: MemoryActor, task_contract_ref: str, profile_id: str | None, query: str | None,
                 token_budget: int, as_of: str | None) -> MemoryRecall:
        profile = self.m.profiles.get(profile_id) if profile_id else self.m.profiles.for_role(actor.role,
                                                                                             self.task_type or "default")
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
            for i in r.items]
        return MemoryRecall(items=items, abstained=r.abstained, retrieval_id=r.retrieval_id)
