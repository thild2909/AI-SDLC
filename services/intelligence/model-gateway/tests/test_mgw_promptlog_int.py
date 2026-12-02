"""Postgres prompt log + model quality stores (migration 0060) under RLS. Needs compose Postgres with 0060 applied
(`-m integration`); skipped otherwise."""
from __future__ import annotations

import os
import uuid

import pytest
from msn_model_gateway.config import PromptLogPolicy, TenantPolicy
from msn_model_gateway.envelope import load_keyring
from msn_model_gateway.modelstats import PgQualityStore, PgTaskOutcomes, QualityRecord
from msn_model_gateway.promptlog import (
    CaptureInput,
    PgPromptLogStore,
    PromptLogger,
    PromptLogQuery,
)
from msn_model_gateway.redaction import Redactor

pytestmark = [pytest.mark.integration, pytest.mark.asyncio]
URL = os.environ.get("MSN_MGW_TEST_DATABASE_URL", "postgresql://msn:msn_dev_password@localhost:15432/msn")


def _require_0060() -> None:
    try:
        import psycopg

        with psycopg.connect(URL, autocommit=True, connect_timeout=3) as conn:
            conn.execute("SELECT 1 FROM llm.prompt_logs LIMIT 1")
            conn.execute("SELECT 1 FROM llm.model_quality LIMIT 1")
    except Exception as exc:  # noqa: BLE001
        pytest.skip(f"postgres (with migration 0060) not reachable: {exc}")


async def test_prompt_log_store_rls_query_and_purge():
    _require_0060()
    a, b = f"t_pl_{uuid.uuid4().hex[:8]}", f"t_pl_{uuid.uuid4().hex[:8]}"
    store = PgPromptLogStore(URL)
    now = [1_796_083_200.0]
    pl = PromptLogger(store, load_keyring({}, "test"), Redactor(), clock=lambda: now[0], settings_ttl_s=0)
    try:
        pol = TenantPolicy()
        await pl.put_settings(a, pol, PromptLogPolicy(enabled=True, retention_days=1), "user:admin")
        assert (await pl.effective(a, pol)).source == "admin" and (await pl.effective(b, pol)).source == "default"
        row = await pl.capture(CaptureInput(a, pol, "req-1", "chat", "msn-fast", "ok",
                                            {"messages": [{"role": "user", "content": "mail jane@example.com"}]},
                                            completion="done", attribution={"task_id": "T1", "trace_id": "a" * 32}))
        assert row is not None
        got = await store.query(a, PromptLogQuery(task_id="T1"))
        assert [g.log_id for g in got] == [row.log_id]
        assert await store.query(b, PromptLogQuery()) == []
        assert await store.get(b, row.log_id) is None
        full = await store.get(a, row.log_id)
        content = pl.open(full)
        assert "jane@example.com" not in str(content) and content["completion"] == "done"
        assert await store.purge("2026-12-01T12:00:00Z") == 0
        assert await store.purge("2026-12-03T00:00:00Z") >= 1  # wall-clock now() also bounds the RLS policy
    finally:
        await store.close()


async def test_quality_store_latest_per_model_suite_and_task_outcomes():
    _require_0060()
    t = f"t_mq_{uuid.uuid4().hex[:8]}"
    q, outcomes = PgQualityStore(URL), PgTaskOutcomes(URL)
    try:
        await q.add([QualityRecord(t, "m", "s", 0.4, "bench", "2026-11-01T00:00:00Z"),
                     QualityRecord(t, "m", "s", 0.8, "bench", "2026-11-02T00:00:00Z", samples=10)])
        latest = await q.latest(t)
        assert len(latest) == 1 and latest[0].score == pytest.approx(0.8) and latest[0].samples == 10
        assert await q.latest(f"{t}_other") == []
        assert await outcomes.outcomes(t, ["no-such-task"]) == {}
    finally:
        await q.close()
        await outcomes.close()
