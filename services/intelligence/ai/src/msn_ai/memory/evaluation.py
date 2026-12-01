"""Memory Evaluation (docs/07 §11.1): metrics from the shadow/inject usage log, feedback and task outcomes, plus the
forgetting-correctness checks (target leak rate 0)."""
from __future__ import annotations

from collections.abc import Sequence

from pydantic import BaseModel, ConfigDict

from .store.types import MemoryStore, RetrievalRecord
from .types import RetrieveResult


def _ratio(a: float, b: float) -> float | None:
    return None if b == 0 else a / b


class _M(BaseModel):
    model_config = ConfigDict(extra="forbid")


class PrecisionAtK(_M):
    k: int
    precision: float | None
    judged: int


class UtilityUplift(_M):
    inject_success_rate: float | None
    shadow_success_rate: float | None
    uplift: float | None
    inject_n: int
    shadow_n: int


class ConflictStats(_M):
    total: int
    resolved: int
    contradicted: int
    unverified: int
    resolution_rate: float | None


class TokenEfficiency(_M):
    total_memory_tokens: int
    avg_tokens_per_retrieval: float | None
    tokens_per_verified_task: float | None


class RecallReport(_M):
    gold: int
    retrieved: int
    recall: float | None
    missing: list[str]


class LeakedItem(_M):
    memory_id: str
    where: list[str]


class ForgettingCheck(_M):
    checked: int
    leaked: list[LeakedItem]
    leak_rate: float


class MemoryEvaluationReport(_M):
    precision_at_k: PrecisionAtK
    utility: UtilityUplift
    staleness_rate: float | None
    conflicts: ConflictStats
    token_efficiency: TokenEfficiency
    isolation_violations: int
    abstention_rate: float | None
    cross_agent_consistency: float | None


class MemoryEvaluator:
    def __init__(self, store: MemoryStore) -> None:
        self.store = store

    def precision_at_k(self, tenant_id: str, k: int = 5) -> PrecisionAtK:
        """% of injected memories (rank ≤ k) judged relevant ('used' | 'helpful') among those with feedback."""
        judged = [u for u in self.store.list_usage(tenant_id) if u.mode == "inject" and u.rank <= k and u.feedback]
        relevant = sum(1 for u in judged if u.feedback in ("used", "helpful"))
        return PrecisionAtK(k=k, precision=_ratio(relevant, len(judged)), judged=len(judged))

    @staticmethod
    def recall(results: Sequence[RetrieveResult], gold: Sequence[str], *, include_shadow: bool = False) -> RecallReport:
        """Retrieval recall vs a benchmark gold set (docs/07 §11.1 'Retrieval Recall')."""
        got = {i.memory_id for r in results for i in [*r.items, *(r.shadow if include_shadow else [])]}
        g = list(dict.fromkeys(gold))
        hit = [x for x in g if x in got]
        return RecallReport(gold=len(g), retrieved=len(hit), recall=_ratio(len(hit), len(g)),
                            missing=[x for x in g if x not in got])

    def utility_uplift(self, tenant_id: str) -> UtilityUplift:
        """Task success uplift between inject arm and shadow (control) arm."""
        rs = [r for r in self.store.list_retrievals(tenant_id) if r.task_outcome]
        inj = [r for r in rs if r.mode == "inject" and r.stats.returned > 0]
        sh = [r for r in rs if r.mode == "shadow"]

        def rate(xs: list[RetrievalRecord]) -> float | None:
            return _ratio(sum(1 for r in xs if r.task_outcome == "success"), len(xs))

        a, b = rate(inj), rate(sh)
        return UtilityUplift(inject_success_rate=a, shadow_success_rate=b,
                             uplift=a - b if a is not None and b is not None else None, inject_n=len(inj),
                             shadow_n=len(sh))

    def report(self, tenant_id: str, k: int = 5) -> MemoryEvaluationReport:
        rs = self.store.list_retrievals(tenant_id)
        stale = sum(r.stats.stale_excluded for r in rs)
        returned = sum(r.stats.returned + r.stats.shadow_returned for r in rs)
        conflicts = sum(r.stats.conflicts for r in rs)
        resolved = sum(r.stats.conflicts_resolved for r in rs)
        contradicted = sum(r.stats.conflicts_contradicted for r in rs)
        tokens = sum(r.stats.tokens for r in rs)
        verified = sum(1 for r in rs if r.task_outcome == "success")
        return MemoryEvaluationReport(
            precision_at_k=self.precision_at_k(tenant_id, k), utility=self.utility_uplift(tenant_id),
            staleness_rate=_ratio(stale, stale + returned),
            conflicts=ConflictStats(total=conflicts, resolved=resolved, contradicted=contradicted,
                                    unverified=conflicts - resolved - contradicted,
                                    resolution_rate=_ratio(resolved + contradicted, conflicts)),
            token_efficiency=TokenEfficiency(total_memory_tokens=tokens, avg_tokens_per_retrieval=_ratio(tokens, len(rs)),
                                             tokens_per_verified_task=_ratio(tokens, verified)),
            isolation_violations=sum(r.stats.isolation_violations for r in rs),
            abstention_rate=_ratio(sum(1 for r in rs if r.abstained), len(rs)),
            cross_agent_consistency=self.cross_agent_consistency(tenant_id),
        )

    def staleness_of_used(self, tenant_id: str) -> float | None:
        """% of injected memory uses whose memory is no longer current/valid now (docs/07 'Memory Staleness')."""
        usage = [u for u in self.store.list_usage(tenant_id) if u.mode == "inject"]
        stale = 0
        for u in usage:
            cur = self.store.get_current(tenant_id, u.memory_id)
            if cur is None or cur.forgotten_at or cur.lifecycle_status.value in ("superseded", "retired", "rejected"):
                stale += 1
        return _ratio(stale, len(usage))

    def cross_agent_consistency(self, tenant_id: str) -> float | None:
        """% of subjects injected for ≥2 roles where every role got the same memory@version."""
        rs = {r.retrieval_id: r for r in self.store.list_retrievals(tenant_id)}
        usage = [u for u in self.store.list_usage(tenant_id) if u.mode == "inject"]
        by_subject: dict[str, tuple[set[str], set[str]]] = {}
        for u in usage:
            row = self.store.get_current(tenant_id, u.memory_id)
            r = rs.get(u.retrieval_id)
            if row is None or r is None:
                continue
            roles, versions = by_subject.setdefault(row.subject, (set(), set()))
            roles.add(r.role)
            versions.add(f"{u.memory_id}@{u.memory_version}")
        shared = [v for v in by_subject.values() if len(v[0]) >= 2]
        return _ratio(sum(1 for v in shared if len(v[1]) == 1), len(shared))

    def forgetting_correctness(self, tenant_id: str, memory_ids: Sequence[str],
                               probes: Sequence[RetrieveResult] = (), caches: Sequence[object] = ()) -> ForgettingCheck:
        """Hard forget: no trace in structured store, text index, vector index, evidence, links, usage log, probe
        retrievals or any cache exposing `references(tenant_id, memory_id) -> bool`."""
        leaked: list[LeakedItem] = []
        for mid in memory_ids:
            where = self.store.presence(tenant_id, mid).where()
            where += [f"retrieval:{p.retrieval_id}" for p in probes
                      if any(i.memory_id == mid for i in [*p.items, *p.shadow])]
            where += [f"cache:{type(c).__name__}" for c in caches if _cache_refs(c, tenant_id, mid)]
            if where:
                leaked.append(LeakedItem(memory_id=mid, where=where))
        return ForgettingCheck(checked=len(memory_ids), leaked=leaked,
                               leak_rate=len(leaked) / len(memory_ids) if memory_ids else 0.0)

    def soft_forgetting_correctness(self, tenant_id: str, memory_ids: Sequence[str],
                                    probes: Sequence[RetrieveResult] = ()) -> ForgettingCheck:
        """Soft-forgotten memories legitimately keep audit history rows; only index/retrieval presence leaks."""
        leaked: list[LeakedItem] = []
        for mid in memory_ids:
            p = self.store.presence(tenant_id, mid)
            cur = self.store.get_current(tenant_id, mid)
            where: list[str] = []
            if p.text:
                where.append("text")
            if p.vector:
                where.append("vector")
            if cur is not None and not cur.forgotten_at:
                where.append("structured(active)")
            where += [f"retrieval:{pr.retrieval_id}" for pr in probes
                      if any(i.memory_id == mid for i in [*pr.items, *pr.shadow])]
            if where:
                leaked.append(LeakedItem(memory_id=mid, where=where))
        return ForgettingCheck(checked=len(memory_ids), leaked=leaked,
                               leak_rate=len(leaked) / len(memory_ids) if memory_ids else 0.0)


def _cache_refs(cache: object, tenant_id: str, memory_id: str) -> bool:
    fn = getattr(cache, "references", None)
    return bool(fn(tenant_id, memory_id)) if callable(fn) else False

