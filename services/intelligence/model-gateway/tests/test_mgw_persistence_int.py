"""Postgres usage ledger + routing override store (migration 0021) under RLS. Needs compose Postgres (`-m integration`)."""
from __future__ import annotations

import uuid

import pytest

from msn_model_gateway.overrides import RoutingOverride
from msn_model_gateway.persistence import PgOverrideStore, PgUsageLedger, UsageRow, VersionConflict

pytestmark = [pytest.mark.integration, pytest.mark.asyncio]
URL = "postgresql://msn:msn_dev_password@localhost:15432/msn"


def _admin():
    try:
        import psycopg
        conn = psycopg.connect(URL, autocommit=True, connect_timeout=3)
        conn.execute("SELECT 1 FROM llm.usage LIMIT 1")
        return conn
    except Exception as exc:  # noqa: BLE001
        pytest.skip(f"postgres (with migration 0021) not reachable: {exc}")


async def test_usage_ledger_rls_append_only_and_idempotent():
    conn = _admin()
    a, b = f"t_ml_{uuid.uuid4().hex[:8]}", f"t_ml_{uuid.uuid4().hex[:8]}"
    ledger = PgUsageLedger(URL)
    try:
        row = UsageRow(usage_id=uuid.uuid4().hex, tenant_id=a, request_id="req_1", endpoint="chat", requested_model="msn-fast",
                       status="ok", created_at="2026-12-01T00:00:00Z", deployment="anthropic/claude-haiku-5-5",
                       tokens_in=10, tokens_out=5, cost_usd=0.001, latency_ms=120, agent_role="developer")
        await ledger.record(row)
        await ledger.record(UsageRow(**{**row.__dict__, "usage_id": uuid.uuid4().hex}))  # same request id → no dup
        got = await ledger.recent(a, "2026-01-01T00:00:00Z")
        assert len(got) == 1 and got[0].cost_usd == pytest.approx(0.001) and got[0].agent_role == "developer"
        assert await ledger.recent(b, "2026-01-01T00:00:00Z") == []
        # status/error_class consistency is a DB constraint; the ledger swallows (and counts) write errors
        errors: list[int] = []
        bad = PgUsageLedger(URL, on_error=lambda: errors.append(1))
        await bad.record(UsageRow(usage_id="x", tenant_id=a, request_id="req_2", endpoint="chat", requested_model="m",
                                  status="error", created_at="2026-12-01T00:00:00Z", error_class=None))
        assert errors == [1]
        await bad.close()
        # the app role cannot update the ledger
        with ledger.pg.tenant_tx(a) as c, pytest.raises(Exception):  # noqa: B017
            c.execute("UPDATE llm.usage SET cost_usd = 0")
    finally:
        conn.execute("DELETE FROM llm.usage WHERE tenant_id IN (%s, %s)", (a, b))
        conn.close()
        await ledger.close()


async def test_override_store_versions_rls_and_conflicts():
    conn = _admin()
    a, b = f"t_mo_{uuid.uuid4().hex[:8]}", f"t_mo_{uuid.uuid4().hex[:8]}"
    store = PgOverrideStore(URL, ttl_s=0)
    try:
        assert await store.active(a) is None
        v1 = await store.put(a, RoutingOverride(tiers={"msn-fast": ("claude-haiku",)}), applied_by="user:x",
                             expected_version=0, change_id="rc_1", approval_id=None)
        v2 = await store.put(a, RoutingOverride(disabled_deployments=("openai/gpt-4.1",)), applied_by="user:y",
                             expected_version=1, change_id="rc_2", approval_id="ap_1")
        assert (v1.version, v2.version) == (1, 2)
        act = await store.active(a)
        assert act is not None and act.version == 2 and act.approval_id == "ap_1"
        assert act.override.disabled_deployments == ("openai/gpt-4.1",)
        with pytest.raises(VersionConflict):
            await store.put(a, RoutingOverride(), applied_by="u", expected_version=1, change_id=None, approval_id=None)
        assert await store.active(b) is None  # cross-tenant isolation
        rows = conn.execute("SELECT version, status FROM llm.routing_overrides WHERE tenant_id = %s ORDER BY version",
                            (a,)).fetchall()
        assert rows == [(1, "superseded"), (2, "active")]
    finally:
        conn.execute("DELETE FROM llm.routing_overrides WHERE tenant_id IN (%s, %s)", (a, b))
        conn.close()
        await store.close()


async def test_credential_store_envelope_only_and_rls():
    from msn_model_gateway.credentials import CredentialService, PgCredentialStore
    from msn_model_gateway.envelope import load_keyring

    conn = _admin()
    a, b = f"t_mc_{uuid.uuid4().hex[:8]}", f"t_mc_{uuid.uuid4().hex[:8]}"
    store = PgCredentialStore(URL)
    svc = CredentialService(store, load_keyring({}, "test"), ttl_s=0)
    try:
        await svc.set(a, "openai", kind="openai", api_base=None, region=None, enabled=True, secret="sk-pg-secret-0001",
                      actor="user:x", pending=False)
        await svc.set(a, "openai", kind="openai", api_base=None, region=None, enabled=True, secret="sk-pg-secret-0002",
                      actor="user:x", pending=True)
        recs = await svc.records(a)
        assert len(recs) == 1 and recs[0].pending is not None and recs[0].pending.op == "set"
        assert svc.secret(recs[0]) == "sk-pg-secret-0001"
        raw = conn.execute("SELECT envelope::text, pending::text, key_kid FROM llm.provider_credentials WHERE tenant_id = %s", (a,)).fetchone()
        assert "sk-pg-secret" not in raw[0] and "sk-pg-secret" not in raw[1] and raw[2] == "dev-kek"
        await svc.activate(a, "openai", version=recs[0].pending.version, actor="user:y")
        assert svc.secret((await svc.records(a))[0]) == "sk-pg-secret-0002"
        assert await svc.records(b) == []
        # last test result persists, also for a provider without a stored credential (env-only)
        await svc.record_test(a, "anthropic", {"ok": False, "detail": "401", "latencyMs": 7, "at": "2026-12-01T00:00:00Z"}, kind="anthropic")
        rec = next(r for r in await svc.records(a) if r.provider_id == "anthropic")
        assert rec.last_test == {"ok": False, "detail": "401", "latencyMs": 7, "at": "2026-12-01T00:00:00Z"} and rec.envelope is None
    finally:
        conn.execute("DELETE FROM llm.provider_credentials WHERE tenant_id IN (%s, %s)", (a, b))
        conn.close()
        await store.close()
