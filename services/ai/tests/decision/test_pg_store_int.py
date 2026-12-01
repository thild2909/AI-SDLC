"""Integration: judgments persisted in policy.judgments under RLS (tenant_tx)."""
from __future__ import annotations

import uuid

import psycopg
import pytest
from msn_ai.core.settings import get_settings
from msn_ai.core.vocabulary import DecidedBy, RiskTier
from msn_ai.decision import DecisionPlane, PgJudgmentStore, RiskSignals, default_plane
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

pytestmark = pytest.mark.integration


def test_pg_judgment_store_roundtrip_and_isolation() -> None:
    url = get_settings().database_url
    try:
        psycopg.connect(url, connect_timeout=3).close()
    except psycopg.OperationalError as exc:
        pytest.skip(f"compose Postgres not reachable: {exc}")
    pool: ConnectionPool[psycopg.Connection[dict[str, object]]] = ConnectionPool(
        url, min_size=1, max_size=2, kwargs={"row_factory": dict_row}, open=True)
    try:
        tenant = f"t-{uuid.uuid4().hex[:8]}"
        plane = default_plane(DecisionPlane(store=PgJudgmentStore(pool)))
        rec = plane.decide("risk_tier", RiskSignals("Refund flow", touched_paths=("src/billing/x.ts",)), tenant,
                           subject_kind="work_item_intake", subject_id="WI-1")
        assert rec.decision is RiskTier.T3
        rows = plane.store.list(tenant, "risk_tier")
        assert len(rows) == 1 and rows[0].decision == "T3" and rows[0].decided_by is DecidedBy.RULE
        assert plane.store.list(f"{tenant}-other", "risk_tier") == []  # RLS
        assert plane.agreement_stats(tenant, "risk_tier").total == 1
    finally:
        pool.close()
