"""PgMarketplaceStore / PgSkillUsageStore (migration 0028) under RLS. Needs the compose Postgres (`-m integration`)."""
from __future__ import annotations

import uuid
from collections.abc import Iterator
from typing import Any

import pytest

from msn_ai.agents.marketplace import MarketplaceService, PgMarketplaceStore, PgSkillUsageStore
from msn_ai.agents.skills import Actor, PgSkillStore, SkillRegistry

from .test_marketplace import NOW, FakeSource, marketplace_files

pytestmark = pytest.mark.integration


@pytest.fixture
def pg_pool() -> Iterator[Any]:
    try:
        from psycopg.rows import dict_row
        from psycopg_pool import ConnectionPool
        pool = ConnectionPool("postgresql://msn:msn_dev_password@localhost:15432/msn", min_size=1, max_size=2,
                              kwargs={"row_factory": dict_row}, open=True, timeout=5)
        with pool.connection() as c:
            c.execute("SELECT 1 FROM agents.marketplaces LIMIT 1")
    except Exception as exc:  # noqa: BLE001
        pytest.skip(f"postgres (with migration 0028) not reachable: {exc}")
    yield pool
    pool.close()


def test_pg_marketplace_import_and_isolation(pg_pool: Any) -> None:
    tenant, other = f"t-{uuid.uuid4().hex[:8]}", f"t-{uuid.uuid4().hex[:8]}"
    reg = SkillRegistry(PgSkillStore(pg_pool, ttl_s=0))
    store = PgMarketplaceStore(pg_pool)
    svc = MarketplaceService(store, reg, source=lambda: FakeSource(marketplace_files()), clock=lambda: NOW)  # type: ignore[arg-type, return-value]
    lead, admin = Actor(tenant, "user:lead", frozenset({"lead"})), Actor(tenant, "user:admin", frozenset({"admin"}))
    m = svc.add(lead, "https://github.com/acme/plugins")
    assert m.skills == 2 and m.connectors == 2 and m.criteria
    v = svc.import_skill(lead, "plugins", "skill:docs/release-notes")
    assert v.skill_id == "plugins/release-notes" and reg.get(tenant, "plugins/release-notes").versions[0].status == "draft"
    svc.mark_connector_imported(admin, "plugins", "connector:docs/kb", "int_" + "1" * 26)
    svc.sync(lead, "plugins")  # re-sync keeps the import records
    by = {i.item_id: i for i in svc.items(tenant, "plugins")}
    assert by["skill:docs/release-notes"].imported_as == "plugins/release-notes"
    assert by["connector:docs/kb"].imported_as == "int_" + "1" * 26
    assert svc.marketplaces(other) == [] and svc.items(other) == []   # RLS
    svc.remove(admin, "plugins")
    assert svc.items(tenant) == []


def test_pg_skill_usage(pg_pool: Any) -> None:
    tenant, other = f"t-{uuid.uuid4().hex[:8]}", f"t-{uuid.uuid4().hex[:8]}"
    u = PgSkillUsageStore(pg_pool)
    u.record(tenant, [("tdd", "agent", "developer"), ("tdd", "agent", "developer"), ("adr-writing", "assistant", "")])
    u.record(other, [("tdd", "agent", "qa")])
    rows = u.summary(tenant, 30)
    assert [(r.skill_id, r.uses, r.agent_uses, r.assistant_uses, r.roles) for r in rows] == [("tdd", 2, 2, 0, {"developer": 2}), ("adr-writing", 1, 0, 1, {})]
