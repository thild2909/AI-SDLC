"""PgPolicySource (migrations 0050 knowledge.items/item_versions, 0017 arch.adrs): approved item versions + accepted
ADRs read under RLS, project overrides, TTL cache. Needs the compose Postgres (`-m integration`)."""
from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Iterator
from typing import Any

import pytest

from msn_ai.core.db import tenant_tx
from msn_ai.review import PgPolicySource
from msn_ai.review.org_policy import effective_license_policy

pytestmark = pytest.mark.integration
DSN = "postgresql://msn:msn_dev_password@localhost:15432/msn"


@pytest.fixture
def pg_pool() -> Iterator[Any]:
    try:
        from psycopg.rows import dict_row
        from psycopg_pool import ConnectionPool
        pool = ConnectionPool(DSN, min_size=1, max_size=2, kwargs={"row_factory": dict_row}, open=True, timeout=5)
        with pool.connection() as c:
            c.execute("SELECT 1 FROM knowledge.items LIMIT 1")
    except Exception as exc:  # noqa: BLE001
        pytest.skip(f"postgres (with migration 0050) not reachable: {exc}")
    yield pool
    pool.close()


def _h(x: Any) -> str:
    return hashlib.sha256(json.dumps(x, sort_keys=True).encode()).hexdigest()


def _item(conn: Any, tenant: str, item_id: str, item_type: str, versions: list[dict[str, Any]], *, project: str | None = None,
          approved: int | None = 1, domain: str = "technical") -> None:
    conn.execute(
        "INSERT INTO knowledge.items (tenant_id, item_id, project_id, kb, sdlc_domain, item_type, item_key, title, status, current_version,"
        " approved_version, created_by, approved_by, approved_at) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'user:t',%s,CASE WHEN %s THEN now() END)",
        (tenant, item_id, project, "project" if project else "organization", domain, item_type, item_id, f"{item_type} {item_id}",
         "approved" if approved else "draft", len(versions), approved, "user:lead" if approved else None, bool(approved)))
    for i, content in enumerate(versions, start=1):
        conn.execute("INSERT INTO knowledge.item_versions (tenant_id, item_id, version, content, content_hash, created_by) VALUES (%s,%s,%s,%s::jsonb,%s,'user:t')",
                     (tenant, item_id, i, json.dumps(content), _h(content)))


def test_pg_policy_source_reads_approved_versions_under_rls(pg_pool: Any) -> None:
    tenant, other, project = f"t-{uuid.uuid4().hex[:8]}", f"t-{uuid.uuid4().hex[:8]}", f"p-{uuid.uuid4().hex[:6]}"
    adr_id = f"adr_{uuid.uuid4().hex[:10]}"
    try:
        with tenant_tx(tenant, pg_pool) as conn:
            # v1 approved, v2 drafted later: the APPROVED version is the effective one
            _item(conn, tenant, "lic-org", "license_policy", [{"forbidden": ["GPL-3.0"]}, {"forbidden": ["MIT"]}])
            _item(conn, tenant, "lic-proj", "license_policy", [{"forbidden": ["AGPL-3.0"]}], project=project)
            _item(conn, tenant, "lic-other-proj", "license_policy", [{"forbidden": ["EPL-2.0"]}], project="p-elsewhere")
            _item(conn, tenant, "lic-draft", "license_policy", [{"forbidden": ["BSD-3-Clause"]}], approved=None)
            _item(conn, tenant, "stack", "tech_stack", [{"strict": True, "entries": [{"name": "MongoDB", "category": "database", "status": "hold", "packages": ["mongoose"]}]}])
            _item(conn, tenant, "bad", "tech_stack", [{"entries": "not-a-list"}])  # invalid content: skipped
            _item(conn, tenant, "ac1", "architecture_constraint", [{"adr_id": "ADR-001", "statement": "No Kafka.", "forbid": ["kafka"]}],
                  project=project, domain="architecture")
            body = {"options": [{"title": "PostgreSQL"}, {"title": "MongoDB"}], "decision": "PostgreSQL it is."}
            conn.execute("INSERT INTO arch.adrs (adr_id, tenant_id, project_id, number, title, status, options, decision, content_hash, created_by)"
                         " VALUES (%s,%s,%s,2,'Datastore','accepted',%s::jsonb,%s,%s,'user:t')",
                         (adr_id, tenant, project, json.dumps(body["options"]), body["decision"], _h(body)))
        src = PgPolicySource(pg_pool, ttl_s=60)
        lics = src.license_policies(tenant, project)
        assert {i.item_key for i in lics} == {"lic-org", "lic-proj"} and {i.ref for i in lics} == {"ki:lic-org@v1", "ki:lic-proj@v1"}
        eff = effective_license_policy(lics)
        assert eff is not None and sorted(eff.forbidden) == ["AGPL-3.0", "GPL-3.0"]
        assert [i.item_key for i in src.license_policies(tenant, "")] == ["lic-org"]
        [stack] = src.tech_stacks(tenant, project)
        assert stack.content.strict and stack.content.entries[0].status == "hold" and stack.scope == "organization"
        cons = src.architecture_constraints(tenant, project)
        assert [(c.ref, c.content.forbid, c.content.severity) for c in cons] == [
            ("ki:ac1@v1", ["kafka"], "blocking"), (f"adr:{adr_id}", ["mongodb"], "warning")]
        # RLS: another tenant sees nothing
        assert PgPolicySource(pg_pool, ttl_s=0).license_policies(other, project) == []
        # TTL cache: a newly approved item is visible only after invalidation
        with tenant_tx(tenant, pg_pool) as conn:
            _item(conn, tenant, "lic-late", "license_policy", [{"forbidden": ["SSPL-1.0"]}])
        assert len(src.license_policies(tenant, project)) == 2
        src.invalidate(tenant)
        assert len(src.license_policies(tenant, project)) == 3
    finally:
        from psycopg import connect
        with connect(DSN, autocommit=True) as c:  # owner connection: versions are immutable for aeip_app
            c.execute("DELETE FROM knowledge.item_versions WHERE tenant_id = %s", (tenant,))
            c.execute("DELETE FROM knowledge.items WHERE tenant_id = %s", (tenant,))
            c.execute("DELETE FROM arch.adrs WHERE tenant_id = %s", (tenant,))
