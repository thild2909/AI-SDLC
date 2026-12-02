"""Model comparison & cost-performance (modelstats.py): ledger aggregation, task-outcome join, benchmark quality ingest
and the price + quality feed for the Go router."""
from __future__ import annotations

import pytest
from mgw_fakes import SERVICE_TOKEN, chat
from msn_model_gateway.modelstats import (
    GLOBAL_TENANT,
    InMemoryTaskOutcomes,
    QualityRecord,
    classify_task_status,
    compare,
    quality_for,
)
from msn_model_gateway.persistence import UsageRow

pytestmark = pytest.mark.asyncio


def row(i: int, dep: str | None, status: str = "ok", task: str | None = None, cost: float = 0.01, ms: int = 100,
        logical: str | None = None) -> UsageRow:
    return UsageRow(usage_id=f"u{i}", tenant_id="t", request_id=f"r{i}", endpoint="chat", requested_model="msn-balanced",
                    status=status, created_at=f"2026-12-01T00:00:{i:02d}Z", task_id=task, deployment=dep,
                    provider=dep.split("/")[0] if dep else None, logical_model=logical, cost_usd=cost, latency_ms=ms,
                    tokens_in=10, tokens_out=5, error_class=None if status == "ok" else "transient")


def admin(tenant: str | None = "t_acme") -> dict[str, str]:
    h = {"authorization": f"Bearer {SERVICE_TOKEN}"}
    if tenant:
        h["x-msn-tenant-id"] = tenant
    return h


def test_classify_task_status():
    assert classify_task_status("completed") == "succeeded"
    assert {classify_task_status(s) for s in ("failed", "cancelled", "escalated")} == {"failed"}
    assert classify_task_status("running") == "open" and classify_task_status(None) == "open"


def test_compare_rates_latency_and_cost_per_successful_task():
    rows = [row(1, "a/m", task="T1", cost=0.10, ms=100), row(2, "a/m", task="T1", cost=0.20, ms=300),
            row(3, "a/m", "error", task="T2", cost=0.0, ms=0), row(4, "a/m", task="T2", cost=0.30, ms=200),
            row(5, "b/n", task="T3", cost=1.0, ms=50), row(6, None, "denied")]
    out = {m.model: m for m in compare(rows, {"T1": "succeeded", "T2": "failed", "T3": "open"})}
    assert set(out) == {"a/m", "b/n"}  # refusals before routing are excluded
    a = out["a/m"]
    assert (a.calls, a.ok, a.errors) == (4, 3, 1)
    assert a.success_rate == 0.75 and a.error_rate == 0.25
    assert a.p50_ms == 200 and a.p95_ms == pytest.approx(290)
    assert a.cost_usd == pytest.approx(0.6) and a.cost_per_call == pytest.approx(0.15)
    assert (a.tasks, a.tasks_succeeded, a.tasks_failed, a.task_success_rate) == (2, 1, 1, 0.5)
    assert a.cost_per_successful_task == pytest.approx(0.30)  # only T1's calls (0.1 + 0.2) / 1 completed task
    assert a.error_classes == {"transient": 1} and a.provider == "a"
    b = out["b/n"]
    assert b.task_success_rate is None and b.cost_per_successful_task is None


def test_compare_group_by_logical_model():
    rows = [row(1, "a/m", logical="L"), row(2, "b/m", logical="L"), row(3, "c/x")]
    out = {m.model: m for m in compare(rows, {}, "logical_model")}
    assert out["L"].calls == 2 and out["L"].provider is None and out["c/x"].calls == 1


def test_quality_precedence():
    g = [QualityRecord(GLOBAL_TENANT, "L", "s", 0.5, "bench", "2026-11-01T00:00:00Z"),
         QualityRecord(GLOBAL_TENANT, "a/m", "s", 0.6, "bench", "2026-11-02T00:00:00Z")]
    t = [QualityRecord("t", "L", "s", 0.9, "bench", "2026-10-01T00:00:00Z")]
    assert quality_for("a/m", "L", t, g).score == 0.9      # tenant score wins
    assert quality_for("a/m", "L", [], g).score == 0.6     # deployment beats logical
    assert quality_for("b/m", "L", [], g).score == 0.5
    assert quality_for("b/m", "L", [], g, suite="other") is None


async def test_admin_comparison_joins_ledger_outcomes_quality_and_price(gw):
    for task in ("T1", "T1", "T2"):
        r = await gw.post("/v1/chat/completions", chat("hi", "msn-fast"), gw.svc(task=task))
        assert r.status_code == 200
        gw.clock.t += 1
    r = await gw.post("/v1/chat/completions", chat("hi", "msn-balanced"), gw.svc(task="T2"))
    assert r.status_code == 200
    gw.gateway.task_outcomes = InMemoryTaskOutcomes({("t_acme", "T1"): "completed", ("t_acme", "T2"): "running"})
    r = await gw.client.post("/admin/models/quality", headers=admin(None), json={
        "suite": "model-comparison", "run_id": "bench-1", "measured_at": "2026-11-30T00:00:00Z",
        "scores": [{"model": "mocky", "score": 0.42, "samples": 20, "pass_rate": 0.4}, {"model": "ghost/x", "score": 0.1}]})
    assert r.status_code == 201, r.text
    assert r.json() == {"stored": 2, "scope": "global", "suite": "model-comparison", "measured_at": "2026-11-30T00:00:00Z",
                        "unknown_models": ["ghost/x"]}
    c = (await gw.client.get("/admin/models/comparison", headers=admin())).json()
    assert c["task_outcomes_available"] and c["group_by"] == "deployment"
    by = {m["model"]: m for m in c["models"]}
    local = by["local/llama3.1"]
    assert local["calls"] == 3 and local["success_rate"] == 1.0 and local["tasks"] == 2 and local["tasks_succeeded"] == 1
    assert local["quality"]["score"] == 0.42 and local["quality"]["scope"] == "global" and local["quality"]["samples"] == 20
    assert local["price"] == {"input_per_1m": 0.0, "output_per_1m": 0.0, "cached_input_per_1m": None, "cache_write_per_1m": None}
    sonnet = by["anthropic/claude-sonnet-5-5"]
    assert sonnet["cost_usd"] > 0 and sonnet["cost_per_successful_task"] is None and sonnet["price"]["input_per_1m"] == 3
    lg = (await gw.client.get("/admin/models/comparison?group_by=logical_model", headers=admin())).json()
    assert {m["model"] for m in lg["models"]} == {"mocky", "claude-sonnet"}
    assert (await gw.client.get("/admin/models/comparison?group_by=x", headers=admin())).status_code == 400
    assert (await gw.client.get("/admin/models/comparison", headers=admin(None))).status_code == 400


async def test_outcome_source_failure_omits_task_figures(gw):
    class Down:
        async def outcomes(self, tenant_id, task_ids):
            raise RuntimeError("db down")

    assert (await gw.post("/v1/chat/completions", chat("hi", "msn-fast"), gw.svc())).status_code == 200
    gw.gateway.task_outcomes = Down()
    c = (await gw.client.get("/admin/models/comparison", headers=admin())).json()
    assert c["task_outcomes_available"] is False and c["models"][0]["tasks_succeeded"] == 0


async def test_scores_feed_for_router(gw):
    await gw.client.post("/admin/models/quality", headers=admin(None),
                         json={"suite": "s", "scores": [{"model": "claude-sonnet", "score": 0.7}]})
    await gw.client.post("/admin/models/quality", headers=admin(),
                         json={"suite": "s", "scores": [{"model": "anthropic/claude-sonnet-5-5", "score": 0.95}]})
    assert (await gw.post("/v1/chat/completions", chat("hi", "msn-fast"), gw.svc())).status_code == 200
    glob = {m["model"]: m for m in (await gw.client.get("/admin/models/scores", headers=admin(None))).json()["models"]}
    assert "openai/text-embedding-3-small" not in glob  # chat deployments only
    assert glob["anthropic/claude-sonnet-5-5"]["quality"]["score"] == 0.7  # logical global score
    assert glob["secure/claude-sonnet-5-5"]["quality"]["score"] == 0.7
    assert glob["anthropic/claude-sonnet-5-5"]["price"]["output_per_1m"] == 15 and glob["local/llama3.1"]["observed"] is None
    ten = {m["model"]: m for m in (await gw.client.get("/admin/models/scores", headers=admin())).json()["models"]}
    assert ten["anthropic/claude-sonnet-5-5"]["quality"]["score"] == 0.95 and ten["anthropic/claude-sonnet-5-5"]["quality"]["scope"] == "tenant"
    assert ten["secure/claude-sonnet-5-5"]["quality"]["score"] == 0.7
    assert ten["local/llama3.1"]["observed"]["calls"] == 1 and ten["local/llama3.1"]["observed"]["success_rate"] == 1.0


async def test_quality_ingest_validation(gw):
    for bad in ({"suite": "s", "scores": []}, {"suite": "s", "scores": [{"model": "m", "score": 1.5}]},
                {"scores": [{"model": "m", "score": 0.5}]}, {"suite": "s", "scores": [{"model": "m", "score": 0.5, "x": 1}]}):
        r = await gw.client.post("/admin/models/quality", headers=admin(None), json=bad)
        assert r.status_code == 422, bad
    tok = gw.session_token()
    r = await gw.client.post("/admin/models/quality", headers={"authorization": f"Bearer {tok}"},
                             json={"suite": "s", "scores": [{"model": "m", "score": 0.5}]})
    assert r.status_code == 403
