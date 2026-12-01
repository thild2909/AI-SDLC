"""Postgres stores of the context module (migration 0021): ctx.manifests (append-only, RLS) and ctx.templates reads
(active override under RLS; invalid documents ignored). Needs the compose Postgres (`-m integration`)."""
from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from typing import Any

import pytest
from msn_ai.context.manifest import ContextManifest, PgManifestStore, SourceSummary
from msn_ai.context.templates import PgTemplateStore, load_default_templates

pytestmark = pytest.mark.integration


@pytest.fixture
def pg_pool() -> Iterator[Any]:
    try:
        from psycopg.rows import dict_row
        from psycopg_pool import ConnectionPool
        pool = ConnectionPool("postgresql://msn:msn_dev_password@localhost:15432/msn", min_size=1, max_size=2,
                              kwargs={"row_factory": dict_row}, open=True, timeout=5)
        with pool.connection() as c:
            c.execute("SELECT 1 FROM ctx.manifests LIMIT 1")
    except Exception as exc:  # noqa: BLE001
        pytest.skip(f"postgres (with migration 0021) not reachable: {exc}")
    yield pool
    pool.close()


def manifest(tenant: str, mid: str, task: str = "T-1") -> ContextManifest:
    return ContextManifest(
        manifest_id=mid, tenant_id=tenant, project_id="p1", task_id=task, run_id="run_1", kind="build",
        package_ref="ctx_1", digest="d" * 64, agent_role="developer", task_type="feature",
        template_id="developer.feature", template_version=1, template_source="default", profile="standard",
        token_budget=16000, tokens_used=1200, reserve=3200, memory_abstained=False,
        sources=[SourceSummary(source="requirement", enabled=True, priority=100, budget=1900, used=80, items=1, dropped=0,
                               required=True)],
        items=[], dropped=[], ledger=[], created_by="agent:developer", created_at="2026-05-01T00:00:00.000Z")


def test_manifest_store_round_trip_rls_and_append_only(pg_pool: Any) -> None:
    from msn_ai.core.db import system_tx, tenant_tx

    a, b = f"t_cm_{uuid.uuid4().hex[:8]}", f"t_cm_{uuid.uuid4().hex[:8]}"
    store = PgManifestStore(pg_pool)
    try:
        store.save(manifest(a, f"cm_{a}"))
        got = store.get(a, f"cm_{a}")
        assert got is not None and got.sources[0].source == "requirement" and got.run_id == "run_1"
        assert [m.manifest_id for m in store.for_task(a, "T-1")] == [f"cm_{a}"]
        # cross-tenant: invisible, and cannot be written under another tenant's transaction
        assert store.get(b, f"cm_{a}") is None and store.for_task(b, "T-1") == []
        with pytest.raises(Exception):  # noqa: B017
            with tenant_tx(b, pg_pool) as conn:
                conn.execute("INSERT INTO ctx.manifests (manifest_id, tenant_id, task_id, kind, package_ref, digest, "
                             "agent_role, task_type, template_id, template_version, template_source, profile, "
                             "token_budget, tokens_used, reserve, included_count, dropped_count, sources, items, dropped, "
                             "ledger, created_by) VALUES ('cm_x', %s, 'T', 'build', 'p', 'd', 'qa', 'default', "
                             "'qa.default', 1, 'default', 'standard', 10, 1, 1, 0, 0, '[]', '[]', '[]', '[]', 'x')", (a,))
        # append-only: the app role cannot update or delete manifests
        with pytest.raises(Exception):  # noqa: B017
            with tenant_tx(a, pg_pool) as conn:
                conn.execute("UPDATE ctx.manifests SET tokens_used = 0")
    finally:
        with system_tx(pg_pool) as conn:
            conn.execute("DELETE FROM ctx.manifests WHERE tenant_id IN (%s, %s)", (a, b))


def test_template_store_reads_active_override_under_rls(pg_pool: Any) -> None:
    from msn_ai.core.db import system_tx, tenant_tx

    a, b = f"t_ct_{uuid.uuid4().hex[:8]}", f"t_ct_{uuid.uuid4().hex[:8]}"
    base = load_default_templates()["qa.default"]
    doc = {**base.model_dump(mode="json"), "version": 2, "title": "QA tenant"}
    try:
        with tenant_tx(a, pg_pool) as conn:
            conn.execute("INSERT INTO ctx.templates (tenant_id, template_id, version, agent_role, task_type, status, doc, "
                         "doc_hash, created_by, activated_by, activated_at) VALUES (%s, 'qa.default', 2, 'qa', 'default', "
                         "'active', %s::jsonb, 'h', 'user:x', 'user:x', now())", (a, json.dumps(doc)))
            # a broken document in a draft row is never read
            conn.execute("INSERT INTO ctx.templates (tenant_id, template_id, version, agent_role, task_type, status, doc, "
                         "doc_hash, created_by) VALUES (%s, 'qa.default', 3, 'qa', 'default', 'draft', '{}'::jsonb, 'h', "
                         "'user:x')", (a,))
        store = PgTemplateStore(pg_pool, ttl_s=0)
        t = store.active(a, "qa.default")
        assert t is not None and t.version == 2 and t.title == "QA tenant"
        assert store.active(b, "qa.default") is None
        # document versions are immutable (only status/activation columns are updatable)
        with pytest.raises(Exception):  # noqa: B017
            with tenant_tx(a, pg_pool) as conn:
                conn.execute("UPDATE ctx.templates SET doc = '{}'::jsonb WHERE version = 2")
        # an invalid ACTIVE document is ignored (defaults apply), never breaks assembly
        with system_tx(pg_pool) as conn:
            conn.execute("UPDATE ctx.templates SET status = 'retired' WHERE tenant_id = %s AND version = 2", (a,))
            conn.execute("UPDATE ctx.templates SET status = 'active', activated_by = 'u', activated_at = now() "
                         "WHERE tenant_id = %s AND version = 3", (a,))
        assert store.active(a, "qa.default") is None
    finally:
        with system_tx(pg_pool) as conn:
            conn.execute("DELETE FROM ctx.templates WHERE tenant_id IN (%s, %s)", (a, b))
