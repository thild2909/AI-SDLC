from __future__ import annotations

import atexit
import itertools
import uuid
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

import pytest

from msn_ai.knowledge.graph import KnowledgeGraph
from msn_ai.knowledge.memory_store import InMemoryKgStore
from msn_ai.knowledge.model import KgStore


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


_pg_store: object | None = None


def pg_store_or_skip() -> object:
    global _pg_store
    if _pg_store is None:
        try:
            import psycopg

            from msn_ai.core.settings import get_settings
            from msn_ai.knowledge.pg_store import PgKgStore

            url = get_settings().database_url
            with psycopg.connect(url, connect_timeout=3) as conn:
                if conn.execute("SELECT to_regclass('kg.nodes')").fetchone()[0] is None:  # type: ignore[index]
                    raise RuntimeError("schema kg missing (run tools/migrate.py)")
            s = PgKgStore.connect(url, max_size=2)
            atexit.register(s.close)
        except Exception as exc:  # noqa: BLE001
            pytest.skip(f"postgres KG not reachable: {exc}")
        _pg_store = s
    return _pg_store


@pytest.fixture(params=["memory", pytest.param("postgres", marks=pytest.mark.integration)])
def make_env(request: pytest.FixtureRequest) -> Iterator[Callable[[], KgEnv]]:
    created: list[tuple[object, str]] = []
    seq = itertools.count(1)

    def factory() -> KgEnv:
        tenant = f"t_kg_{uuid.uuid4().hex[:10]}"
        store: KgStore = InMemoryKgStore() if request.param == "memory" else pg_store_or_skip()  # type: ignore[assignment]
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
