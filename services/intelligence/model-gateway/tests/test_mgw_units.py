"""Unit tests: breaker, redaction (incl. guard delegation), routing/policy, metering, config."""
from __future__ import annotations

import datetime as dt
import json
from collections import Counter

import pytest
from mgw_fakes import make_config

from msn_model_gateway.breaker import ProviderBreaker, classify_status
from msn_model_gateway.config import Budget, GatewayConfig, TenantPolicy, load_config
from msn_model_gateway.defaults import default_config
from msn_model_gateway.metering import (
    FallbackUsageStore,
    InMemoryUsageStore,
    Totals,
    Usage,
    check_budget,
    cost_usd,
    crossed,
)
from msn_model_gateway.redaction import Redactor, redact_text
from msn_model_gateway.routing import ModelCatalog, RoutingError, plan_route

BASE = "http://127.0.0.1:1"


# ------------------------------------------------------------------ breaker
def test_classify_status():
    assert [classify_status(s) for s in (200, 401, 403, 404, 408, 429, 529, 400, 422, None)] == [
        "ok", "deterministic", "deterministic", "deterministic", "transient", "transient", "transient",
        "client_error", "client_error", "transient"]


def test_breaker_ladder_half_open_single_probe_and_reset():
    b = ProviderBreaker("p", transient_threshold=3, ladder_s=(60, 300, 1800))
    b.on_failure("deterministic", 0, "401")
    assert b.state == "open" and b.open_until == 60 and not b.try_acquire(59)
    assert b.try_acquire(60) and b.state == "half_open"
    assert not b.try_acquire(61)  # only one probe
    b.on_failure("transient", 61, "503")  # failed probe re-trips on the next rung
    assert b.open_until == 361
    assert b.try_acquire(361)
    b.on_failure("transient", 361, "503")
    assert b.open_until == 361 + 1800
    assert b.try_acquire(2161)
    b.on_failure("transient", 2161, "503")
    assert b.open_until == 2161 + 1800  # ladder saturates at 30 min
    b.try_acquire(5000)
    b.on_success()
    assert (b.state, b.trips) == ("closed", 0)


def test_breaker_transient_threshold_and_client_errors():
    b = ProviderBreaker("p", transient_threshold=3, ladder_s=(60,))
    for _ in range(2):
        b.on_failure("transient", 0, "x")
    b.on_failure("client_error", 0, "400")
    assert b.state == "closed"
    b.on_failure("transient", 0, "x")
    assert b.state == "open"


# ------------------------------------------------------------------ redaction
@pytest.mark.parametrize(("text", "kind"), [
    ("key AKIAABCDEFGHIJKLMNOP", "aws_access_key"),
    ("ghp_" + "a" * 36, "github_token"),
    ("sk-ant-" + "b" * 30, "api_key"),
    ("Authorization: Bearer abcdefghijklmnop1234", "bearer_token"),
    ("postgres://user:s3cretpw@db:5432/x", "connection_string"),
    ("password: hunter22x", "credential_assignment"),
    ("-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", "private_key"),
    ("mail bob@example.com", "email"),
    ("card 4111 1111 1111 1111", "credit_card"),
    ("ssn 123-45-6789", "ssn"),
    ("call +1 415-555-0100", "phone"),
])
def test_rules(text, kind):
    out, f = redact_text(text)
    assert f[kind] >= 1 and f"[REDACTED:{kind}]" in out


def test_luhn_and_flags_and_idempotence():
    assert redact_text("order 4111 1111 1111 1112")[1]["credit_card"] == 0
    assert redact_text("bob@example.com", pii=False)[1] == Counter()
    once, _ = redact_text("AKIAABCDEFGHIJKLMNOP")
    assert redact_text(once)[1] == Counter()
    out, _ = redact_text("postgres://user:s3cretpw@db/x")
    assert out.startswith("postgres://user:[REDACTED")


@pytest.mark.asyncio
async def test_request_walker_only_touches_text_and_skips_thinking():
    body = {"model": "m", "system": [{"type": "text", "text": "mail a@b.co"}], "messages": [
        {"role": "user", "content": [{"type": "text", "text": "AKIAABCDEFGHIJKLMNOP"},
                                     {"type": "image", "source": {"type": "base64", "data": "bob@example.com"}}]},
        {"role": "assistant", "content": [{"type": "thinking", "thinking": "bob@example.com", "signature": "sig"},
                                          {"type": "tool_use", "id": "bob@example.com", "name": "f", "input": {"q": "x@y.io"}}]},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "pwd=abcdef123"}]},
    ]}
    out, rep = await Redactor().redact_request(body, secrets=True, pii=True)
    s = json.dumps(out)
    assert "a@b.co" not in s and "AKIAABCDEFGHIJKLMNOP" not in s and "x@y.io" not in s and "abcdef123" not in s
    assert out["messages"][1]["content"][0]["thinking"] == "bob@example.com"  # signed block untouched
    assert out["messages"][0]["content"][1]["source"]["data"] == "bob@example.com"
    assert out["messages"][1]["content"][1]["id"] == "bob@example.com"
    assert body["messages"][0]["content"][0]["text"] == "AKIAABCDEFGHIJKLMNOP"  # input not mutated
    assert rep.total == 4


class FakeGuard:
    def __init__(self, fail: bool = False) -> None:
        self.fail, self.calls = fail, []

    async def scan(self, text: str, include_pii: bool):
        self.calls.append((text, include_pii))
        if self.fail:
            raise ConnectionError("guard down")
        return text.replace("INTERNAL-SECRET-42", "[REDACTED:custom_secret]"), Counter({"custom_secret": text.count("INTERNAL-SECRET-42")})


@pytest.mark.asyncio
async def test_guard_delegation_then_local_scan_and_fallback_on_error():
    g = FakeGuard()
    out, rep = await Redactor(g).redact_texts(["INTERNAL-SECRET-42 and bob@example.com"], secrets=True, pii=True)
    assert out == ["[REDACTED:custom_secret] and [REDACTED:email]"]
    assert rep.guard_used and rep.findings == Counter({"custom_secret": 1, "email": 1})
    assert g.calls == [("INTERNAL-SECRET-42 and bob@example.com", True)]
    out, rep = await Redactor(FakeGuard(fail=True)).redact_texts(["AKIAABCDEFGHIJKLMNOP"], secrets=True, pii=True)
    assert out == ["[REDACTED:aws_access_key]"] and rep.guard_errors == 1


# ------------------------------------------------------------------ routing / policy
def _catalog(cfg: GatewayConfig | None = None) -> ModelCatalog:
    return ModelCatalog(cfg or make_config(BASE))


def test_resolve_tiers_refs_aliases():
    cat = _catalog()
    assert [c.id for c in cat.resolve("msn-balanced")] == ["anthropic/claude-sonnet-5-5", "secure/claude-sonnet-5-5", "openai/gpt-4o"]
    assert [c.id for c in cat.resolve("secure/claude-sonnet-5-5")] == ["secure/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"]
    assert [c.id for c in cat.resolve("claude-sonnet-5-5")][0] == "anthropic/claude-sonnet-5-5"  # glob alias
    assert [c.id for c in cat.resolve("tier:msn-fast")] == ["local/llama3.1"]
    with pytest.raises(RoutingError) as e:
        cat.resolve("nope")
    assert e.value.status == 404


def test_plan_posture_filter_and_rejections():
    plan = plan_route(_catalog(), TenantPolicy(), "msn-balanced", mode="chat", estimated_input_tokens=10)
    assert [c.id for c in plan.candidates] == ["anthropic/claude-sonnet-5-5", "secure/claude-sonnet-5-5"]
    assert dict(plan.rejected)["openai/gpt-4o"].startswith("posture 10 below primary posture 50")


def test_plan_zdr_region_allowlists_context_and_session_scope():
    cat = _catalog()
    p = plan_route(cat, TenantPolicy(zdr_required=True), "msn-balanced", mode="chat", estimated_input_tokens=1)
    assert all(c.provider.zdr for c in p.candidates)
    p = plan_route(cat, TenantPolicy(allowed_providers=("secure",)), "msn-balanced", mode="chat", estimated_input_tokens=1)
    assert [c.id for c in p.candidates] == ["secure/claude-sonnet-5-5"]
    with pytest.raises(RoutingError, match="no model allowed") as e:
        plan_route(cat, TenantPolicy(allowed_regions=("eu",)), "msn-balanced", mode="chat", estimated_input_tokens=1)
    assert e.value.status == 403 and any("region" in r for r in e.value.reasons)
    assert plan_route(cat, TenantPolicy(allowed_models=("msn-balanced",)), "claude-sonnet", mode="chat", estimated_input_tokens=1)
    with pytest.raises(RoutingError, match="max context"):
        plan_route(cat, TenantPolicy(max_context_tokens=5), "msn-balanced", mode="chat", estimated_input_tokens=6)
    with pytest.raises(RoutingError) as e:
        plan_route(cat, TenantPolicy(), "msn-balanced", mode="chat", estimated_input_tokens=1, session_models=("msn-fast",))
    assert "session token" in " ".join(e.value.reasons)
    with pytest.raises(RoutingError):
        plan_route(cat, TenantPolicy(), "msn-embed", mode="chat", estimated_input_tokens=1)


def test_unconfigured_providers_excluded_before_posture_baseline():
    cat = ModelCatalog(make_config(BASE), configured={"secure", "openai", "local"})
    p = plan_route(cat, TenantPolicy(), "msn-balanced", mode="chat", estimated_input_tokens=1)
    assert [c.id for c in p.candidates] == ["secure/claude-sonnet-5-5"] and p.primary_posture == 80


# ------------------------------------------------------------------ metering / budgets
def test_usage_normalisation_and_cost():
    cfg = make_config(BASE)
    cand = _catalog(cfg).candidate("anthropic/claude-sonnet-5-5")
    u = Usage.from_openai({"prompt_tokens": 150, "completion_tokens": 20, "prompt_tokens_details": {"cached_tokens": 50}})
    assert (u.input_tokens, u.cache_read_tokens, u.output_tokens) == (100, 50, 20)
    assert cost_usd(cfg, cand, u) == pytest.approx((100 * 3 + 50 * 0.3 + 20 * 15) / 1e6)
    assert Usage.from_anthropic({"input_tokens": 1, "cache_creation_input_tokens": 2, "output_tokens": 3}).total == 6


def test_cost_falls_back_to_litellm_cost_map():
    cfg = make_config(BASE, prices={})
    cand = _catalog(cfg).candidate("openai/gpt-4o")
    assert cost_usd(cfg, cand, Usage(input_tokens=1_000_000)) > 0


def test_threshold_crossing():
    b = Budget(usd=1.0, tokens=1000)
    assert crossed(b, Totals(0.4, 0), Totals(0.9, 0)) == [("usd", 50, 1.0), ("usd", 80, 1.0)]
    assert crossed(b, Totals(0.9, 900), Totals(1.0, 1000)) == [("usd", 100, 1.0), ("tokens", 100, 1000.0)]
    assert crossed(None, Totals(), Totals(5, 5)) == []


@pytest.mark.asyncio
async def test_budget_check_and_fallback_store():
    class Broken:
        async def get(self, key):
            raise ConnectionError("redis down")

        add = get

        async def ping(self):
            raise ConnectionError("down")

    store = FallbackUsageStore(Broken())
    pol = TenantPolicy(budget=Budget(tokens=10), task_budget=Budget(usd=0.5))
    now = dt.datetime(2026, 12, 1, tzinfo=dt.UTC)
    assert await check_budget(store, "t", "k", pol, now) is None
    await store.add("tenant:t:2026-12", 0.0, 10, None)
    assert store.degraded
    d = await check_budget(store, "t", "k", pol, now)
    assert (d.scope, d.dimension) == ("tenant", "tokens")
    mem = InMemoryUsageStore()
    await mem.add("task:t:k", 0.5, 1, None)
    d = await check_budget(mem, "t", "k", pol, now)
    assert (d.scope, d.dimension) == ("task", "usd")
    assert await store.ping() is False


# ------------------------------------------------------------------ config
def test_default_config_is_valid_and_covers_tiers_and_providers():
    cfg = default_config()
    assert {"msn-fast", "msn-balanced", "msn-frontier"} <= set(cfg.tiers)
    assert {p.kind for p in cfg.providers} == {"anthropic", "openai", "bedrock", "azure", "ollama"}
    assert cfg.provider("ollama-local").effective_posture == 100


def test_config_validation_and_loading(tmp_path):
    data = json.loads(make_config(BASE).model_dump_json())
    data["tiers"]["broken"] = ["does-not-exist"]
    with pytest.raises(ValueError, match="unknown model"):
        GatewayConfig.model_validate(data)
    dup = json.loads(make_config(BASE).model_dump_json())
    dup["models"]["gpt2"] = dup["models"]["gpt"]
    with pytest.raises(ValueError, match="more than one model"):
        GatewayConfig.model_validate(dup)
    good = make_config(BASE).model_dump_json()
    assert load_config(config_json=good).tiers == make_config(BASE).tiers
    p = tmp_path / "gw.json"
    p.write_text(good)
    assert load_config(config_file=str(p), tenants_json='{"t_new": {"zdr_required": true}}').tenants["t_new"].zdr_required
    y = tmp_path / "gw.yaml"
    y.write_text("x: 1")
    with pytest.raises(ValueError, match="no YAML"):
        load_config(config_file=str(y))
