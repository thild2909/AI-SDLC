from __future__ import annotations

import itertools
import uuid
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

import pytest

from msn_ai.knowledge.graph import KnowledgeGraph
from msn_ai.knowledge.memory_store import InMemoryKgStore
from msn_ai.knowledge.model import KgStore

NEO4J_URI = "bolt://localhost:7687"
NEO4J_AUTH = ("neo4j", "msn_dev_password")


class FakeClock:
    def __init__(self, start: str = "2026-01-01T00:00:00+00:00") -> None:
        self.t = datetime.fromisoformat(start)

    def __call__(self) -> datetime:
        return self.t

    def advance(self, seconds: float = 1.0) -> None:
        self.t = self.t + timedelta(seconds=seconds)

    def iso(self) -> str:
        from msn_ai.knowledge.model import iso
        return iso(self.t)


@dataclass
class KgEnv:
    kg: KnowledgeGraph
    clock: FakeClock
    tenant: str
    store: KgStore


_neo4j_store: object | None = None


def neo4j_store_or_skip() -> object:
    global _neo4j_store
    if _neo4j_store is None:
        try:
            from msn_ai.knowledge.neo4j_store import Neo4jKgStore
            s = Neo4jKgStore.connect(NEO4J_URI, *NEO4J_AUTH)
            s._driver.verify_connectivity()
        except Exception as exc:  # noqa: BLE001
            pytest.skip(f"neo4j not reachable: {exc}")
        _neo4j_store = s
    return _neo4j_store


@pytest.fixture(params=["memory", pytest.param("neo4j", marks=pytest.mark.integration)])
def make_env(request: pytest.FixtureRequest) -> Iterator[Callable[[], KgEnv]]:
    created: list[tuple[object, str]] = []
    seq = itertools.count(1)

    def factory() -> KgEnv:
        tenant = f"t_kg_{uuid.uuid4().hex[:10]}"
        store: KgStore = InMemoryKgStore() if request.param == "memory" else neo4j_store_or_skip()  # type: ignore[assignment]
        clock = FakeClock()
        kg = KnowledgeGraph(store, clock=clock, new_id=lambda: f"node_{tenant}_{next(seq):04d}")
        created.append((store, tenant))
        return KgEnv(kg, clock, tenant, store)

    yield factory
    for store, tenant in created:
        purge = getattr(store, "purge_tenant", None)
        if purge is not None:
            purge(tenant)


def utc(s: str) -> datetime:
    return datetime.fromisoformat(s).replace(tzinfo=UTC)
