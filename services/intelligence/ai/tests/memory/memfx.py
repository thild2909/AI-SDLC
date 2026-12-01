"""Shared fixtures: both store implementations (InMemory + Postgres/RLS), deterministic manager, actors, fakes.

The Postgres parametrisation is marked `integration` (compose DB at localhost:15432); it is skipped when unreachable.
Every test uses a unique tenant (`pyt_…`), rows are purged at session end.
"""
from __future__ import annotations

import itertools
import json
import os
import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any

import pytest
from msn_ai.core.settings import get_settings
from msn_ai.core.vocabulary import AgentRole, Trust
from msn_ai.memory import (
    Classification,
    EvidenceRefInput,
    InMemoryMemoryStore,
    LifecycleStatus,
    ListEventSink,
    ManualClock,
    MemoryActor,
    MemoryDomain,
    MemoryForm,
    MemoryKind,
    MemoryManager,
    MemoryScope,
    MemoryStore,
    MemoryUnit,
    Neighbor,
    PgMemoryStore,
    RetrieveQuery,
    RetrieveResult,
    Sensitivity,
    SourceCheck,
    SourceRef,
    SourceResolution,
    WriteInput,
    sequential_ids,
)
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

_seq = itertools.count(1)
_RUN = uuid.uuid4().hex[:6]


def unique_tenant(prefix: str = "t") -> str:
    return f"pyt_{prefix}_{_RUN}_{os.getpid()}_{next(_seq)}"


@pytest.fixture(scope="session")
def pg_pool() -> Iterator[ConnectionPool]:
    url = get_settings().database_url
    try:
        pool = ConnectionPool(url, min_size=1, max_size=8, kwargs={"row_factory": dict_row}, open=True, timeout=5)
        with pool.connection() as c:
            c.execute("SELECT 1 FROM memory.memory_units LIMIT 1")
    except Exception as exc:  # noqa: BLE001
        pytest.skip(f"compose Postgres unavailable: {exc}")
    yield pool
    with pool.connection() as c:  # owner role bypasses RLS: purge test tenants
        for t in ("memory_units", "memory_evidence", "memory_links", "retrievals", "memory_usage", "audit_log",
                  "skills_index", "consolidation_jobs", "requirement_profiles"):
            c.execute(f"DELETE FROM memory.{t} WHERE tenant_id LIKE 'pyt\\_%%'")
        c.execute(r"DELETE FROM memory.requirement_profiles WHERE profile_id LIKE 'pyt\_%%'")
        c.commit()
    pool.close()


@pytest.fixture(params=["memory", pytest.param("pg", marks=pytest.mark.integration)])
def store_kind(request: pytest.FixtureRequest) -> str:
    return str(request.param)


@pytest.fixture
def make_store(store_kind: str, request: pytest.FixtureRequest) -> Any:
    def mk() -> MemoryStore:
        if store_kind == "memory":
            return InMemoryMemoryStore()
        pool: ConnectionPool = request.getfixturevalue("pg_pool")
        return PgMemoryStore(pool)
    return mk


@dataclass
class Fx:
    m: MemoryManager
    store: MemoryStore
    clock: ManualClock
    events: ListEventSink
    tenant: str
    project: str = "p_main"

    def actor(self, role: str, **o: Any) -> MemoryActor:
        base: dict[str, Any] = {"tenant_id": self.tenant, "project_id": self.project, "principal": f"agent:{role}",
                                "agent_run_id": f"ar_{role}", "role": AgentRole(role)}
        return MemoryActor(**{**base, **o})

    def human(self, **o: Any) -> MemoryActor:
        base: dict[str, Any] = {"tenant_id": self.tenant, "project_id": self.project, "principal": "human:owner",
                                "role": AgentRole.ARCHITECT}
        return MemoryActor(**{**base, **o})

    def system(self, **o: Any) -> MemoryActor:
        base: dict[str, Any] = {"tenant_id": self.tenant, "project_id": self.project, "principal": "system:test",
                                "role": AgentRole.ORCHESTRATOR}
        return MemoryActor(**{**base, **o})


def make_fx(store: MemoryStore, tenant: str | None = None, **opts: Any) -> Fx:
    t = tenant or unique_tenant()
    clock = ManualClock("2026-03-01T00:00:00.000Z")
    events = ListEventSink()
    m = MemoryManager(store, clock=clock, ids=sequential_ids(f"{t}_"), events=events, **opts)
    return Fx(m=m, store=store, clock=clock, events=events, tenant=t)


@pytest.fixture
def fx(make_store: Any) -> Fx:
    return make_fx(make_store())


ROLE_FOR = {"decision": "architect", "architecture": "architect", "negative": "architect", "failure": "developer",
            "task": "developer", "learning": "developer", "verification": "qa", "security": "security",
            "environment": "devops", "project": "ba", "glossary": "ba", "preference": "product",
            "strategic": "orchestrator"}


def w(f: Fx, actor: MemoryActor, key: str, **kw: Any) -> MemoryUnit:
    """Terse write helper (form semantic / scope project / evidence ['e'] by default)."""
    data: dict[str, Any] = {"form": "semantic", "scope": "project", "evidence_refs": ["e"], "content": "c"}
    data.update(kw)
    return f.m.write(WriteInput(actor=actor, idempotency_key=key, **data))


def _seed(f: Fx, actor: MemoryActor, ev_prefix: str, *, domain: str, subject: str, content: Any,
          text: str | None = None, kind: str | None = None, key: str | None = None, status: str = "approved",
          authoritative_source: dict[str, Any] | None = None, classification: str | None = None,
          access_roles: list[str] | None = None, valid_from: str | None = None, scope: str = "project",
          source_trust: str | None = None, form: str = "semantic") -> MemoryUnit:
    u = f.m.write(WriteInput(
        actor=actor, idempotency_key=key or f"{ev_prefix}:{subject}:{json.dumps(content, sort_keys=True)}",
        form=MemoryForm(form), domain=MemoryDomain(domain), scope=MemoryScope(scope), subject=subject, content=content,
        text=text, kind=MemoryKind(kind) if kind else None,
        evidence_refs=[EvidenceRefInput(evidence_id=f"{ev_prefix}_{subject}_{int(f.clock.now().timestamp() * 1000)}",
                                        source_kind="repo")],
        authoritative_source=SourceRef.model_validate(authoritative_source) if authoritative_source else None,
        sensitivity=Sensitivity(classification=Classification(classification)) if classification else None,
        access_roles=[AgentRole(r) for r in access_roles] if access_roles else None, valid_from=valid_from,
        source_trust=Trust(source_trust) if source_trust else None))
    f.clock.advance(minutes=1)
    f.m.transition(f.human(), u.memory_id, LifecycleStatus.VALIDATED, reason="seed")
    if status == "approved":
        f.m.transition(f.human(), u.memory_id, LifecycleStatus.APPROVED, reason="seed")
    f.clock.advance(minutes=1)
    return f.m.get(f.system(), u.memory_id)


def seed_approved(f: Fx, *, role: str | None = None, **kw: Any) -> MemoryUnit:
    """Write as `role` (agent), then promote to approved via a human, advancing the clock between steps."""
    return _seed(f, f.actor(role or ROLE_FOR.get(kw["domain"], "developer")), "ev", **kw)


def seed_as_human(f: Fx, **kw: Any) -> MemoryUnit:
    """Seeds that need a writer outside the role table (repository/shared/organization) use a human principal."""
    return _seed(f, f.human(), "evh", **kw)


def retrieve_as(f: Fx, role: str, profile_id: str, **extra: Any) -> RetrieveResult:
    data: dict[str, Any] = {"task_contract_ref": "tc_1", "token_budget": 20_000}
    data.update(extra)
    return f.m.retrieve(RetrieveQuery(actor=f.actor(role), profile_id=profile_id, **data))


class FakeVerifier:
    """Source of truth: subject → current value. resolve() picks the memory whose content['value'] matches."""

    def __init__(self) -> None:
        self.truth: dict[str, Any] = {}
        self.available = True
        self.calls = {"resolve": 0, "check": 0}

    @staticmethod
    def _value(m: MemoryUnit) -> Any:
        return m.content.get("value") if isinstance(m.content, dict) else None

    def resolve(self, *, tenant_id: str, project_id: str | None, subject: str,
                candidates: list[MemoryUnit]) -> SourceResolution:
        self.calls["resolve"] += 1
        if not self.available or subject not in self.truth:
            return SourceResolution("unavailable")
        hit = next((c for c in candidates if self._value(c) == self.truth[subject]), None)
        return SourceResolution("match", hit.memory_id, f"ev_src_{subject}") if hit else SourceResolution("none")

    def check(self, *, tenant_id: str, memory: MemoryUnit) -> SourceCheck:
        self.calls["check"] += 1
        if not self.available or memory.subject not in self.truth:
            return SourceCheck("unavailable")
        if self._value(memory) == self.truth[memory.subject]:
            return SourceCheck("consistent", f"ev_chk_{memory.subject}")
        return SourceCheck("inconsistent", detail=f"source now says {json.dumps(self.truth[memory.subject])}")


class FakeGraph:
    def __init__(self, edges: dict[str, list[str]]) -> None:
        self.edges = edges

    def neighbors(self, *, tenant_id: str, project_id: str | None, seeds: list[str], depth: int) -> list[Neighbor]:
        out: list[Neighbor] = []
        seen = set(seeds)
        frontier = list(seeds)
        for d in range(1, depth + 1):
            nxt: list[str] = []
            for s in frontier:
                for n in self.edges.get(s, []):
                    if n not in seen:
                        seen.add(n)
                        nxt.append(n)
                        out.append(Neighbor(n, d))
            frontier = nxt
        return out
