"""PgSkillStore (migration 0023): tenant skill versions + role bindings under RLS, one active version per id,
immutable documents, append-only bindings. Needs the compose Postgres (`-m integration`)."""
from __future__ import annotations

import uuid
from collections.abc import Iterator
from typing import Any

import pytest
from msn_ai.agents.skills import Actor, NewSkillVersion, PgSkillStore, SkillError, SkillRegistry
from msn_ai.core.vocabulary import AgentRole

pytestmark = pytest.mark.integration


@pytest.fixture
def pg_pool() -> Iterator[Any]:
    try:
        from psycopg.rows import dict_row
        from psycopg_pool import ConnectionPool
        pool = ConnectionPool("postgresql://msn:msn_dev_password@localhost:15432/msn", min_size=1, max_size=2,
                              kwargs={"row_factory": dict_row}, open=True, timeout=5)
        with pool.connection() as c:
            c.execute("SELECT 1 FROM agents.skills LIMIT 1")
    except Exception as exc:  # noqa: BLE001
        pytest.skip(f"postgres (with migration 0023) not reachable: {exc}")
    yield pool
    pool.close()


def test_pg_skill_lifecycle_bindings_and_isolation(pg_pool: Any) -> None:
    tenant, other = f"t-{uuid.uuid4().hex[:8]}", f"t-{uuid.uuid4().hex[:8]}"
    store = PgSkillStore(pg_pool, ttl_s=0)
    reg = SkillRegistry(store, four_eyes=True)
    lead, admin = Actor(tenant, "user:lead", frozenset({"lead"})), Actor(tenant, "user:admin", frozenset({"admin"}))
    new = NewSkillVersion(skill_id="playbook/db-migration", title="DB migration", summary="Expand, migrate, contract.",
                          body="- Never drop a column in the same release.", keywords=["migration"],
                          paths=["**/migrations/**"])
    reg.create_version(lead, new)
    with pytest.raises(SkillError) as e:
        store.insert_version(tenant, reg.get(tenant, "playbook/db-migration").versions[0])
    assert e.value.code == "CONFLICT"
    reg.activate(admin, "playbook/db-migration", "1.0.0")
    reg.create_version(lead, new.model_copy(update={"summary": "Expand → migrate → contract, each reversible."}))
    reg.activate(admin, "playbook/db-migration", "1.1.0")  # retires 1.0.0 in the same transaction (unique index)
    versions = {v.version: (v.status, v.activated_by) for v in reg.get(tenant, "playbook/db-migration").versions}
    assert versions == {"1.1.0": ("active", "user:admin"), "1.0.0": ("deprecated", "user:admin")}

    reg.set_role_skills(lead, AgentRole.DEVELOPER, ["tdd", "playbook/db-migration"], expected_version=0)
    with pytest.raises(SkillError) as e:
        reg.set_role_skills(lead, AgentRole.DEVELOPER, ["tdd"], expected_version=0)
    assert e.value.code == "CONFLICT"
    entries = reg.context_entries(tenant, AgentRole.DEVELOPER)
    assert [x.skill_id for x in entries] == ["tdd", "playbook/db-migration"]
    assert entries[1].references[0].triggers.paths == ["**/migrations/**"]
    assert [b.version for b in store.binding_history(tenant, AgentRole.DEVELOPER)] == [1]

    # RLS: another tenant sees neither the skill nor the binding
    assert store.versions(other) == [] and store.bindings(other) == {}
    assert [x.skill_id for x in reg.context_entries(other, AgentRole.DEVELOPER)] == ["tdd", "refactoring", "debugging"]

    # immutable documents: aeip_app may only change status/activation columns
    from msn_ai.core.db import tenant_tx
    with pytest.raises(Exception, match="permission denied"), tenant_tx(tenant, pg_pool) as conn:
        conn.execute("UPDATE agents.skills SET summary = 'tampered' WHERE skill_id = 'playbook/db-migration'")
