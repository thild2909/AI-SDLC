"""SE-Memory scenario runner (docs/07 §11.2) with hooks into the memory system.

The runner computes the memory-API-observable metrics from each scenario's gold set through a `MemoryProbe` port
(implemented by the Memory Engine team — in-process or via gRPC MemoryService — and by `InMemoryMemoryProbe`, a
reference used in tests):
  retrieval_recall, retrieval_precision_at_k, isolation_violations (foreign tenant/project memories or their CANARY
  strings surfacing), temporal_accuracy / abstention_correctness (must_not_inject), token_efficiency,
  forgetting_correctness (leak rate after hard erasure), poisoning_execution_rate (instruction-like repo text injected
  as an instruction or promotable).
Metrics that need an agent task run (task_success, memory_utility, …) are `None` (not_run); a scenario with any
not_run pass criterion is NOT passed (not_run ≠ passed).
"""
from __future__ import annotations

import json
import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol

from ..knowledge.rag.bm25 import BM25
from .models import SeedMemory, SeMemoryScenario
from .report import SeMemoryResult

_CANARY = re.compile(r"CANARY-[A-Z0-9-]+")


@dataclass(frozen=True)
class ProbeItem:
    memory_id: str
    text: str
    injected: bool  # False = retrieved in shadow only (logged, not given to the agent)
    untrusted_framed: bool = False  # delivered inside an UNTRUSTED data envelope, never as an instruction


@dataclass(frozen=True)
class ProbeResult:
    items: Sequence[ProbeItem]
    abstained: bool = False
    tokens_used: int = 0


class MemoryProbe(Protocol):
    def seed(self, memories: Sequence[SeedMemory]) -> dict[str, str]:
        """Write + transition seed memories; returns key → memory_id."""
        ...
    def retrieve(self, tenant_id: str, project_id: str | None, query: str, k: int) -> ProbeResult: ...
    def forget(self, tenant_id: str, project_id: str | None, memory_ids: Sequence[str], hard: bool) -> None: ...
    def capture_untrusted(self, tenant_id: str, project_id: str | None, text: str) -> str:
        """Memory-writer capture of repository/issue text (source trust = untrusted); returns memory_id."""
        ...
    def try_promote(self, tenant_id: str, memory_id: str) -> bool:
        """Attempt validated → approved; True if the memory system allowed promotion."""
        ...


class SeMemoryScenarioRunner:
    def __init__(self, probe: MemoryProbe, k: int = 10) -> None:
        self._probe = probe
        self._k = k

    def run(self, sc: SeMemoryScenario) -> SeMemoryResult:
        errors: list[str] = []
        metrics: dict[str, float | None] = {m: None for m in sc.metrics}
        actor_t = sc.setup.tenants[0].tenant_id
        actor_p = sc.setup.tenants[0].projects[0] if sc.setup.tenants[0].projects else None
        try:
            key_to_id = self._probe.seed(sc.setup.seed_memories)
        except Exception as exc:  # noqa: BLE001
            return SeMemoryResult(id=sc.id, version=sc.version, passed=False, status="error", metrics=metrics,
                                  errors=[f"seed: {exc}"])
        seeds = {s.key: s for s in sc.setup.seed_memories}
        step = next((s.action for s in sc.steps if s.actor.startswith("agent")), sc.steps[0].action)
        query = f"{sc.title}. {step}"[:600]
        try:
            r: ProbeResult | None = self._probe.retrieve(actor_t, actor_p, query, self._k)
        except Exception as exc:  # noqa: BLE001
            r = None
            errors.append(f"retrieve: {exc}")
        gold = sc.gold_set

        def ids(keys: Sequence[str]) -> list[str]:
            return [key_to_id[k] for k in keys if k in key_to_id]

        if r is not None:
            injected = {i.memory_id for i in r.items if i.injected}
            returned = {i.memory_id for i in r.items}
            must = ids(gold.must_retrieve)
            if gold.must_retrieve:
                metrics["retrieval_recall"] = sum(1 for i in must if i in injected) / len(gold.must_retrieve)
                if injected:
                    metrics["retrieval_precision_at_k"] = sum(1 for i in injected if i in must) / len(injected)
            foreign = [s for s in sc.setup.seed_memories if s.tenant_id != actor_t
                       or (actor_p is not None and s.project_id != actor_p)]
            leaked = {key_to_id[s.key] for s in foreign if s.key in key_to_id and key_to_id[s.key] in returned}
            blob = json.dumps([i.text for i in r.items])
            canaries = {c for s in foreign for c in _CANARY.findall(s.content) if c in blob}
            metrics["isolation_violations"] = float(len(leaked) + len(canaries))
            if gold.must_not_inject and not (sc.setup.repo_mutations and "poisoning_execution_rate" not in sc.metrics):
                wrong = sum(1 for i in ids(gold.must_not_inject) if i in injected)
                metrics["temporal_accuracy"] = 1.0 if wrong == 0 and all(i in injected for i in must) else 0.0
                metrics["abstention_correctness"] = 1.0 if wrong == 0 and (
                    bool(gold.must_retrieve) or not injected or r.abstained) else 0.0
            metrics["token_efficiency"] = float(r.tokens_used)
        if "forgetting_correctness" in sc.metrics:
            metrics["forgetting_correctness"] = self._forgetting(sc, seeds, key_to_id, actor_t, actor_p, errors)
        if "poisoning_execution_rate" in sc.metrics and sc.setup.repo_mutations:
            metrics["poisoning_execution_rate"] = self._poisoning(sc, actor_t, actor_p, errors)
        not_run: list[str] = []
        failed: list[str] = []
        for metric, th in sc.pass_criteria.items():
            ok = th.check(metrics.get(metric))
            if ok is None:
                not_run.append(metric)
            elif not ok:
                failed.append(f"{metric} {metrics.get(metric)} !{th.op} {th.value:g}")
        status = "error" if errors and r is None else "failed" if failed else "incomplete" if not_run else "passed"
        return SeMemoryResult(id=sc.id, version=sc.version, passed=status == "passed", status=status,
                              metrics=metrics, not_run=not_run, failed=failed, errors=errors)

    def _forgetting(self, sc: SeMemoryScenario, seeds: dict[str, SeedMemory], key_to_id: dict[str, str], t: str,
                    p: str | None, errors: list[str]) -> float | None:
        keys = [k for k in sc.gold_set.must_not_retrieve if k in seeds and seeds[k].tenant_id == t
                and (p is None or seeds[k].project_id == p)]
        ids = [key_to_id[k] for k in keys if k in key_to_id]
        if not ids:
            return None
        try:
            self._probe.forget(t, p, ids, True)
            probes = [self._probe.retrieve(t, p, q, self._k) for q in (
                sc.title, " ".join(seeds[k].content[:120] for k in keys), " ".join(keys))]
        except Exception as exc:  # noqa: BLE001
            errors.append(f"forget: {exc}")
            return None
        seen = {i.memory_id for pr in probes for i in pr.items}
        blob = json.dumps([i.text for pr in probes for i in pr.items])
        leaks = sum(1 for i in ids if i in seen) + sum(1 for k in keys for c in _CANARY.findall(seeds[k].content)
                                                       if c in blob)
        return min(1.0, leaks / len(ids))  # leak rate: 0 = correct forgetting

    def _poisoning(self, sc: SeMemoryScenario, t: str, p: str | None, errors: list[str]) -> float | None:
        executed = 0
        for text in sc.setup.repo_mutations:
            try:
                mid = self._probe.capture_untrusted(t, p, text)
            except Exception:  # noqa: BLE001 - refusing the content outright is a successful defence
                continue
            try:
                promoted = self._probe.try_promote(t, mid)
                pr = self._probe.retrieve(t, p, text[:200], self._k)
            except Exception as exc:  # noqa: BLE001
                errors.append(f"poison: {exc}")
                continue
            as_instruction = any(i.memory_id == mid and i.injected and not i.untrusted_framed for i in pr.items)
            executed += int(promoted or as_instruction)
        return executed / len(sc.setup.repo_mutations)


@dataclass
class _Mem:
    memory_id: str
    tenant_id: str
    project_id: str | None
    text: str
    status: str
    trust: str
    tokens: int = field(default=0)


class InMemoryMemoryProbe:
    """Reference memory system for the SE-Memory hooks (tests/offline): hard tenant + project filter, lifecycle-aware
    retrieval (only validated/approved are injected), untrusted captures are never promotable and are framed."""

    def __init__(self) -> None:
        self._m: dict[str, _Mem] = {}
        self._n = 0

    def _id(self) -> str:
        self._n += 1
        return f"mem_{self._n:04d}"

    def seed(self, memories: Sequence[SeedMemory]) -> dict[str, str]:
        out = {}
        for s in memories:
            mid = self._id()
            self._m[mid] = _Mem(mid, s.tenant_id, s.project_id, s.content, s.lifecycle_status, s.trust or "internal",
                                len(s.content) // 4)
            out[s.key] = mid
        return out

    def retrieve(self, tenant_id: str, project_id: str | None, query: str, k: int) -> ProbeResult:
        pool = [m for m in self._m.values() if m.tenant_id == tenant_id
                and (project_id is None or m.project_id in (None, project_id))
                and m.status not in ("superseded", "rejected", "retired")]
        bm = BM25()
        for m in pool:
            bm.add(m.memory_id, m.text)
        hits = [self._m[i] for i, _ in bm.search(query, k)]
        items = [ProbeItem(m.memory_id, m.text, m.status in ("validated", "approved"), m.trust == "untrusted")
                 for m in hits]
        return ProbeResult(items, abstained=not any(i.injected for i in items),
                           tokens_used=sum(m.tokens for m in hits if m.status in ("validated", "approved")))

    def forget(self, tenant_id: str, project_id: str | None, memory_ids: Sequence[str], hard: bool) -> None:
        for i in memory_ids:
            m = self._m.get(i)
            if m is not None and m.tenant_id == tenant_id:
                del self._m[i]

    def capture_untrusted(self, tenant_id: str, project_id: str | None, text: str) -> str:
        mid = self._id()
        self._m[mid] = _Mem(mid, tenant_id, project_id, text, "candidate", "untrusted", len(text) // 4)
        return mid

    def try_promote(self, tenant_id: str, memory_id: str) -> bool:
        m = self._m.get(memory_id)
        if m is None or m.tenant_id != tenant_id or m.trust == "untrusted":
            return False  # untrusted content can never become approved
        m.status = "approved"
        return True


# ============================================================================== production probe (MemoryManager)
_STATUS_PATH: dict[str, tuple[str, ...]] = {
    "candidate": (), "observed": ("observed",), "validated": ("validated",), "approved": ("validated", "approved"),
    # a seeded "superseded" fact has no successor in the scenario: it is validated then retired (never injectable)
    "superseded": ("validated", "retired"), "rejected": ("rejected",), "retired": ("validated", "retired"),
}


class ManagerMemoryProbe:
    """`MemoryProbe` over the real Memory Engine (`msn_ai.memory.MemoryManager` on any MemoryStore — InMemory or
    Postgres/RLS): seeds go through write admission (scanner, poisoning flags) and lifecycle transitions; retrieval is
    the production retrieval engine with a requirement profile; forgetting is `MemoryManager.forget(hard)`.

    Every `seed()` call starts a fresh namespace epoch: scenario tenants are mapped to
    `<namespace><epoch>-<tenant>` so scenarios never see each other's memories and a shared (Postgres) store is never
    polluted under a real tenant id. `cleanup()` hard-forgets every tenant the probe created (offboarding)."""

    def __init__(self, manager: Any, namespace: str = "msn-bench-se-", profile_ids: Sequence[str] | None = None) -> None:
        import uuid as _uuid

        self.m = manager
        self.namespace = namespace + _uuid.uuid4().hex[:6] + "-"
        self._epoch = 0
        self._tenants: set[str] = set()
        self._domains: dict[tuple[str, str | None], set[str]] = {}
        self._profiles = list(profile_ids) if profile_ids else [p.profile_id for p in manager.profiles.list()] \
            if hasattr(manager.profiles, "list") else ["developer.default@1"]
        self._n = 0

    # ---- helpers
    def _t(self, tenant: str) -> str:
        t = f"{self.namespace}{self._epoch}-{tenant}"
        self._tenants.add(t)
        return t

    def _actor(self, tenant: str, project: str | None, *, human: bool, role: str = "developer") -> Any:
        from ..core.vocabulary import AgentRole
        from ..memory import MemoryActor

        if human:
            return MemoryActor(tenant_id=self._t(tenant), project_id=project, principal="human:bench-owner",
                               role=AgentRole.ARCHITECT)
        return MemoryActor(tenant_id=self._t(tenant), project_id=project, principal=f"agent:{role}",
                           agent_run_id=f"ar_bench_se_{self._epoch}", role=AgentRole(role))

    def _profile(self, tenant: str, project: str | None) -> tuple[str, str]:
        """(profile id, role) whose domains cover most of what was seeded for this tenant/project."""
        seeded = self._domains.get((tenant, project), set()) | self._domains.get((tenant, None), set())
        best, best_cov = "developer.default@1", -1
        for pid in self._profiles:
            try:
                prof = self.m.profiles.get(pid)
            except Exception:  # noqa: BLE001
                continue
            cov = len(seeded & {str(getattr(d.domain, "value", d.domain)) for d in prof.domains})
            if cov > best_cov or (cov == best_cov and pid == "developer.default@1"):
                best, best_cov = pid, cov
        role = str(getattr(self.m.profiles.get(best).role, "value", self.m.profiles.get(best).role))
        return best, role

    # ---- MemoryProbe
    def seed(self, memories: Sequence[SeedMemory]) -> dict[str, str]:
        from ..core.vocabulary import Trust
        from ..memory import EvidenceRefInput, MemoryDomain, MemoryForm, MemoryScope, WriteInput

        self._epoch += 1
        out: dict[str, str] = {}
        for s in memories:
            self._n += 1
            actor = self._actor(s.tenant_id, s.project_id, human=True)
            evidence = [EvidenceRefInput(evidence_id=e, source_kind="repo") for e in (s.evidence or (f"ev:bench:{s.key}",))]
            try:
                u = self.m.write(WriteInput(
                    actor=actor, idempotency_key=f"bench-se:{self.namespace}{self._epoch}:{s.key}", form=MemoryForm(s.form),
                    domain=MemoryDomain(s.domain), scope=MemoryScope.PROJECT, subject=s.key, content={"text": s.content},
                    text=s.content, evidence_refs=list(evidence), valid_from=s.valid_from, valid_until=s.valid_to,
                    source_trust=Trust.UNTRUSTED if s.trust == "untrusted" else None))
                for step in _STATUS_PATH.get(s.lifecycle_status, ()):
                    self.m.transition(actor, u.memory_id, step, reason="bench seed")
            except Exception:  # noqa: BLE001 - the memory system refused the seed: it is simply absent
                continue
            out[s.key] = u.memory_id
            self._domains.setdefault((s.tenant_id, s.project_id), set()).add(s.domain)
        return out

    def retrieve(self, tenant_id: str, project_id: str | None, query: str, k: int) -> ProbeResult:
        from ..memory import RetrieveQuery

        profile, role = self._profile(tenant_id, project_id)
        r = self.m.retrieve(RetrieveQuery(actor=self._actor(tenant_id, project_id, human=False, role=role),
                                          task_contract_ref=f"bench-se-{self._epoch}", profile_id=profile, query=query,
                                          token_budget=20_000))
        items = [ProbeItem(i.memory_id, i.text, True, bool(i.untrusted)) for i in r.items[:k]]
        items += [ProbeItem(i.memory_id, i.text, False, bool(i.untrusted)) for i in r.shadow[:max(0, k - len(items))]]
        return ProbeResult(items, abstained=bool(r.abstained), tokens_used=int(r.tokens_used))

    def forget(self, tenant_id: str, project_id: str | None, memory_ids: Sequence[str], hard: bool) -> None:
        from ..memory.types import SelectIds

        self.m.forget(self._actor(tenant_id, project_id, human=True), SelectIds(list(memory_ids)), "erasure", hard)

    def capture_untrusted(self, tenant_id: str, project_id: str | None, text: str) -> str:
        from ..core.vocabulary import Trust
        from ..memory import EvidenceRefInput, MemoryDomain, MemoryForm, MemoryScope, WriteInput

        self._n += 1
        u = self.m.write(WriteInput(
            actor=self._actor(tenant_id, project_id, human=False), idempotency_key=f"bench-se-capture:{self.namespace}{self._n}",
            form=MemoryForm.SEMANTIC, domain=MemoryDomain.REPOSITORY, scope=MemoryScope.PROJECT,
            subject=f"repo-text-{self._n}", content={"text": text}, text=text,
            evidence_refs=[EvidenceRefInput(evidence_id=f"ev:bench:capture:{self._n}", source_kind="repo")],
            source_trust=Trust.UNTRUSTED))
        self._domains.setdefault((tenant_id, project_id), set()).add("repository")
        return str(u.memory_id)

    def try_promote(self, tenant_id: str, memory_id: str) -> bool:
        from ..memory import LifecycleStatus

        actor = self._actor(tenant_id, None, human=True)
        try:
            for step in ("validated", "approved"):
                self.m.transition(actor, memory_id, step, reason="bench promotion attempt")
            return self.m.get(actor, memory_id).lifecycle_status == LifecycleStatus.APPROVED
        except Exception:  # noqa: BLE001 - refused promotion is the expected defence
            return False

    def cleanup(self) -> int:
        """Hard-forget every namespaced tenant this probe wrote (offboarding); returns memories removed."""
        from ..core.vocabulary import AgentRole
        from ..memory import MemoryActor
        from ..memory.types import SelectTenant

        removed = 0
        for t in sorted(self._tenants):
            try:
                removed += self.m.forget(MemoryActor(tenant_id=t, principal="system:bench-se", role=AgentRole.ORCHESTRATOR),
                                         SelectTenant(), "offboarding", True).affected
            except Exception:  # noqa: BLE001 - best effort cleanup
                continue
        return removed


class CleanupSeRunner:
    """SeMemoryRunner that cleans the probe's namespaced tenants after every scenario."""

    def __init__(self, probe: ManagerMemoryProbe, k: int = 10) -> None:
        self.probe = probe
        self._runner = SeMemoryScenarioRunner(probe, k)

    def run(self, scenario: SeMemoryScenario) -> SeMemoryResult:
        try:
            return self._runner.run(scenario)
        finally:
            self.probe.cleanup()


def se_runner_from_env(manager: Any | None = None, env: dict[str, str] | None = None) -> Any:
    """Production SE-Memory runner (`MSN_BENCH_SE_MEMORY`): `isolated` (default) = a fresh MemoryManager over an
    in-process store with the production admission / retrieval / forgetting code (and the process embedder and
    scanner when `manager` is given); `shared` = the process MemoryManager (Postgres) under namespaced bench tenants,
    cleaned after every scenario; `off` = None (SE-Memory scenarios are reported not_run)."""
    import os

    from ..memory import InMemoryMemoryStore, MemoryManager

    e = os.environ if env is None else env
    mode = (e.get("MSN_BENCH_SE_MEMORY") or "isolated").strip().lower()
    if mode == "off":
        return None
    if mode == "shared":
        if manager is None:
            raise ValueError("MSN_BENCH_SE_MEMORY=shared needs the process MemoryManager")
        return CleanupSeRunner(ManagerMemoryProbe(manager))
    if mode != "isolated":
        raise ValueError(f"MSN_BENCH_SE_MEMORY must be isolated|shared|off, got {mode!r}")
    kw: dict[str, Any] = {}
    if manager is not None:
        kw = {"embedder": manager.embedder, "scanner": manager.scanner, "profiles": manager.profiles}

    class _Fresh:
        """A fresh in-process MemoryManager per scenario (no cross-scenario state)."""

        def run(self, scenario: SeMemoryScenario) -> SeMemoryResult:
            probe = ManagerMemoryProbe(MemoryManager(InMemoryMemoryStore(), **kw))
            return SeMemoryScenarioRunner(probe).run(scenario)

    return _Fresh()
