"""Model registry & routing overrides, rate limits, usage ledger and admin API (docs/modules/context-models.md)."""
from __future__ import annotations

import pytest

from mgw_fakes import SERVICE_TOKEN, anthropic_message, chat, make_config, msg
from msn_model_gateway.config import TenantPolicy
from msn_model_gateway.overrides import (
    RoutingOverride,
    TenantRouting,
    describe_tiers,
    effective_policy,
    parse_override,
    validate_override,
)
from msn_model_gateway.persistence import InMemoryOverrideStore, UsageRow, VersionConflict, percentile, summarize

CFG = make_config("http://127.0.0.1:1")


# ------------------------------------------------------------------ validation
@pytest.mark.parametrize(("doc", "needle"), [
    ({"tiers": {"msn-nope": ["gpt"]}}, "unknown tier"),
    ({"tiers": {"balanced": ["gpt"]}}, "must match msn-"),
    ({"tiers": {"msn-balanced": ["gpt", "ghost"]}}, "unknown model 'ghost'"),
    ({"tiers": {"msn-balanced": ["gpt", "gpt"]}}, "more than once"),
    ({"tiers": {"msn-balanced": []}}, "at least one model"),
    ({"tiers": {"msn-balanced": ["emb"]}}, "mixes modes"),
    ({"disabled_deployments": ["openai/gpt-9"]}, "does not exist"),
    ({"tenant": {"allowed_providers": ["mars"]}}, "allowed provider 'mars'"),
    ({"tenant": {"allowed_models": ["ghost"]}}, "allowed model 'ghost'"),
    ({"tiers": {"msn-fast": ["mocky"]}, "disabled_deployments": ["local/llama3.1"]}, "no routable deployment"),
])
def test_invalid_overrides_are_rejected(doc, needle):
    o, errors = parse_override(doc)
    assert o is not None, errors
    errs, _ = validate_override(CFG, TenantPolicy(), o)
    assert any(needle in e for e in errs), errs


def test_schema_errors_and_extra_fields():
    o, errors = parse_override({"tiers": {"msn-fast": "mocky"}, "bogus": 1})
    assert o is None and any("bogus" in e for e in errors)
    assert parse_override([1])[1] == ["override must be a JSON object"]
    o, errors = parse_override({"rate_limit": {"requests_per_minute": 0}})
    assert o is None and errors


def test_override_cannot_widen_or_lift_zdr():
    base = TenantPolicy(zdr_required=True, allowed_providers=("secure",))
    o = RoutingOverride(tenant=TenantRouting(zdr_required=False, allowed_providers=("secure", "openai")))
    errs, _ = validate_override(CFG, base, o)
    assert any("cannot be lifted" in e for e in errs) and any("cannot widen" in e for e in errs)
    # effective_policy only ever narrows
    eff = effective_policy(base, RoutingOverride(tenant=TenantRouting(allowed_providers=("secure", "openai"),
                                                                       max_context_tokens=10**9)))
    assert eff.allowed_providers == ("secure",) and eff.zdr_required and eff.max_context_tokens == base.max_context_tokens


def test_valid_override_effective_plans():
    o = RoutingOverride(tiers={"msn-balanced": ("gpt", "claude-sonnet")}, disabled_deployments=("anthropic/claude-sonnet-5-5",))
    errs, warnings = validate_override(CFG, TenantPolicy(), o)
    assert errs == [], errs
    tiers = describe_tiers(CFG, TenantPolicy(), o, None)
    assert tiers["msn-balanced"]["plan"][0] == "openai/gpt-4o" and tiers["msn-balanced"]["overridden"]
    assert "anthropic/claude-sonnet-5-5" not in tiers["msn-balanced"]["plan"]
    assert any(r["deployment"] == "anthropic/claude-sonnet-5-5" and "disabled" in r["reason"]
               for r in tiers["msn-balanced"]["rejected"])
    # credentials only warn
    _, warnings = validate_override(CFG, TenantPolicy(), o, configured=set())
    assert warnings


async def test_override_store_versions_and_conflict():
    s = InMemoryOverrideStore()
    a = await s.put("t1", RoutingOverride(), applied_by="u", expected_version=0, change_id=None, approval_id=None)
    assert a.version == 1
    with pytest.raises(VersionConflict):
        await s.put("t1", RoutingOverride(), applied_by="u", expected_version=0, change_id=None, approval_id=None)
    assert (await s.active("t2")) is None


# ------------------------------------------------------------------ math
def test_percentile_and_summary_math():
    assert percentile([], 0.5) is None
    assert percentile([10.0], 0.9) == 10.0
    assert percentile([1, 2, 3, 4], 0.5) == 2.5
    assert percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9) == pytest.approx(9.1)
    rows = [UsageRow("u1", "t", "r1", "chat", "msn-fast", "ok", "2026-01-01", deployment="a/x", latency_ms=100, cost_usd=0.5,
                     tokens_in=10, tokens_out=5),
            UsageRow("u2", "t", "r2", "chat", "msn-fast", "ok", "2026-01-01", deployment="a/x", latency_ms=300, cost_usd=0.25),
            UsageRow("u3", "t", "r3", "chat", "msn-fast", "unavailable", "2026-01-01", deployment="a/x", error_class="transient"),
            UsageRow("u4", "t", "r4", "chat", "msn-fast", "rate_limited", "2026-01-01", error_class="rate_limit")]
    s = {d.deployment: d for d in summarize(rows)}
    ax = s["a/x"]
    assert ax.calls == 3 and ax.errors == 1 and ax.p50_ms == 200 and ax.p90_ms == pytest.approx(280)
    assert ax.cost_usd == 0.75 and ax.tokens == 15 and ax.error_classes == {"transient": 1}
    assert s["(none)"].rate_limited == 1


# ------------------------------------------------------------------ gateway behaviour
def admin(gw, tenant: str | None = "t_acme") -> dict[str, str]:
    h = {"authorization": f"Bearer {SERVICE_TOKEN}"}
    if tenant:
        h["x-msn-tenant-id"] = tenant
    return h


async def put(gw, override: dict, tenant="t_acme", **extra):
    return await gw.client.put("/admin/routing", json={"override": override, "applied_by": "user:admin", **extra},
                               headers=admin(gw, tenant))


async def test_admin_put_changes_routing_for_that_tenant_only(gw):
    r = await put(gw, {"tiers": {"msn-balanced": ["gpt", "claude-sonnet"]}}, expected_version=0)
    assert r.status_code == 200, r.text
    assert r.json()["version"] == 1
    a = await gw.post("/v1/chat/completions", chat("hi", "msn-balanced"), gw.svc("t_acme"))
    assert a.status_code == 200 and a.headers["x-msn-route"] == "openai/gpt-4o"
    o = await gw.post("/v1/chat/completions", chat("hi", "msn-balanced"), gw.svc("t_resp"))
    assert o.headers["x-msn-route"] == "anthropic/claude-sonnet-5-5"
    got = (await gw.client.get("/admin/routing", headers=admin(gw))).json()
    assert got["active"]["version"] == 1 and got["effective"]["msn-balanced"]["plan"][0] == "openai/gpt-4o"
    assert got["active"]["applied_by"] == "user:admin"
    # stale expected_version → 409; invalid → 422 (nothing persisted)
    assert (await put(gw, {}, expected_version=0)).status_code == 409
    bad = await put(gw, {"tiers": {"msn-balanced": ["ghost"]}})
    assert bad.status_code == 422 and bad.json()["error"]["errors"]
    assert (await gw.client.get("/admin/routing", headers=admin(gw))).json()["active"]["version"] == 1


async def test_disabled_deployment_is_never_routed(gw):
    assert (await put(gw, {"disabled_deployments": ["anthropic/claude-sonnet-5-5"]})).status_code == 200
    r = await gw.post("/v1/messages", msg("hi", "claude-sonnet"), gw.svc())
    assert r.status_code == 200 and r.headers["x-msn-route"] == "secure/claude-sonnet-5-5"
    assert gw.upstream.calls_to("anthropic") == []


async def test_validate_endpoint_is_a_dry_run(gw):
    r = await gw.client.post("/admin/routing/validate", json={"override": {"tiers": {"msn-balanced": ["gpt"]}}}, headers=admin(gw))
    body = r.json()
    assert body["ok"] and body["effective"]["msn-balanced"]["plan"] == ["openai/gpt-4o"]
    assert (await gw.client.get("/admin/routing", headers=admin(gw))).json()["active"] is None
    r = await gw.client.post("/admin/routing/validate", json={"tiers": {"msn-x": ["gpt"]}}, headers=admin(gw))
    assert not r.json()["ok"] and r.json()["errors"]


async def test_admin_requires_service_token_and_tenant(gw):
    assert (await gw.client.get("/admin/routing")).status_code == 401
    tok = gw.session_token()
    r = await gw.client.get("/admin/routing", headers={"authorization": f"Bearer {tok}"})
    assert r.status_code == 403
    assert (await gw.client.get("/admin/routing", headers=admin(gw, None))).status_code == 400
    assert (await gw.client.get("/admin/deployments", headers=admin(gw, None))).status_code == 200


async def test_rate_limit_hits_are_429_and_ledgered(gw):
    assert (await put(gw, {"rate_limit": {"requests_per_minute": 1}})).status_code == 200
    ok = await gw.post("/v1/chat/completions", chat("hi", "msn-fast"), gw.svc())
    assert ok.status_code == 200
    hit = await gw.post("/v1/chat/completions", chat("hi", "msn-fast"), gw.svc())
    assert hit.status_code == 429 and hit.json()["error"]["type"] == "rate_limit_exceeded"
    assert int(hit.headers["retry-after"]) >= 1
    gw.clock.advance(61)
    assert (await gw.post("/v1/chat/completions", chat("hi", "msn-fast"), gw.svc())).status_code == 200
    rows = gw.gateway.ledger.rows
    assert [r.status for r in rows] == ["ok", "rate_limited", "ok"]
    assert rows[1].error_class == "rate_limit" and rows[1].tenant_id == "t_acme"


async def test_ledger_rows_carry_attribution_cost_tokens_and_cache(gw):
    gw.upstream.set("anthropic", body=anthropic_message("x", {"input_tokens": 1000, "output_tokens": 200,
                                                               "cache_read_input_tokens": 500}))
    h = {**gw.svc(), "x-msn-agent-role": "developer", "x-msn-project-id": "prj_1", "x-msn-run-id": "run_7"}
    r = await gw.post("/v1/messages", msg("hi", "msn-balanced"), h)
    assert r.status_code == 200
    row = gw.gateway.ledger.rows[-1]
    assert row.status == "ok" and row.error_class is None
    assert (row.agent_role, row.project_id, row.run_id, row.task_id) == ("developer", "prj_1", "run_7", "task_1")
    assert row.tier == "msn-balanced" and row.deployment == "anthropic/claude-sonnet-5-5" and row.logical_model == "claude-sonnet"
    assert (row.tokens_in, row.tokens_out, row.cache_read_tokens) == (1000, 200, 500) and row.cache_hit
    assert row.cost_usd == pytest.approx((1000 * 3 + 500 * 0.3 + 200 * 15) / 1e6)
    assert row.request_id == r.headers["x-msn-request-id"]


async def test_ledger_records_denials_budget_and_unavailable(gw):
    await gw.post("/v1/chat/completions", chat("hi", "msn-balanced"), gw.svc("t_small"))  # gpt only, but msn-balanced ok
    r = await gw.post("/v1/chat/completions", chat("x" * 400, "gpt"), gw.svc("t_small"))  # over max context 50
    assert r.status_code == 400
    r = await gw.post("/v1/chat/completions", chat("hi", "claude-sonnet"), gw.svc("t_small"))
    assert r.status_code == 403
    gw.upstream.set("anthropic", status=503)
    gw.upstream.set("secure", status=503)
    r = await gw.post("/v1/messages", msg("hi", "claude-sonnet"), gw.svc("t_resp"))
    assert r.status_code == 503
    statuses = [(x.tenant_id, x.status, x.error_class) for x in gw.gateway.ledger.rows]
    assert ("t_small", "error", "client_error") in statuses
    assert ("t_small", "denied", "policy") in statuses
    assert ("t_resp", "unavailable", "transient") in statuses
    one = [x for x in gw.gateway.ledger.rows if x.status == "unavailable"][0]
    assert one.deployment is not None and one.latency_ms >= 0


async def test_deployments_view_reports_breaker_health_and_stats(gw):
    gw.upstream.set("anthropic", status=401)  # deterministic → breaker opens immediately
    await gw.post("/v1/messages", msg("hi", "anthropic/claude-sonnet-5-5"), gw.svc())
    body = (await gw.client.get("/admin/deployments", headers=admin(gw))).json()
    dep = {d["id"]: d for d in body["deployments"]}
    assert dep["anthropic/claude-sonnet-5-5"]["health"]["status"] == "down"
    assert dep["secure/claude-sonnet-5-5"]["health"]["status"] == "healthy"
    assert "msn-balanced" in dep["anthropic/claude-sonnet-5-5"]["tiers"]
    assert body["effective_tiers"]["msn-balanced"]["plan"]
    stats = {s["deployment"]: s for s in body["stats"]}
    assert stats and sum(s["calls"] for s in stats.values()) >= 1
    summary = (await gw.client.get("/admin/usage/summary", headers=admin(gw))).json()
    assert summary["deployments"]
