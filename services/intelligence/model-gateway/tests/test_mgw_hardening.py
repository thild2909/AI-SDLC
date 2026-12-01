"""Review hardening: streamed responses vs response redaction, unpriced models under USD budgets, credential activation
approvals in staging/prod."""
from __future__ import annotations

import base64

import pytest
from mgw_fakes import anthropic_sse, chat, make_config, msg, openai_sse
from msn_model_gateway.config import Budget, Deployment, ModelEntry, TenantPolicy
from msn_model_gateway.credentials import CredentialError, CredentialService, InMemoryCredentialStore
from msn_model_gateway.envelope import load_keyring

pytestmark = pytest.mark.asyncio

SECRET = "AKIAABCDEFGHIJKLMNOP"


# ------------------------------------------------------------------ streaming × LLM_RESPONSE scanning
async def test_stream_rejected_when_tenant_requires_response_redaction(gw):
    for path, body in (("/v1/messages", msg(stream=True)), ("/v1/chat/completions", chat("hi", "gpt", stream=True))):
        r = await gw.post(path, body, gw.svc("t_resp"))
        assert r.status_code == 400, r.text
        assert "redact_response" in r.json()["error"]["message"]
    assert gw.upstream.calls == []  # rejected before any provider call
    ok = await gw.post("/v1/messages", msg(), gw.svc("t_resp"))  # non-streamed still works (and is redacted)
    assert ok.status_code == 200


async def test_streamed_output_findings_are_counted(gw):
    gw.upstream.set("anthropic", sse=anthropic_sse(f"key {SECRET} here"))  # secret split across two deltas
    r = await gw.post("/v1/messages", msg(stream=True), gw.svc())
    assert r.status_code == 200 and SECRET[:8] in r.text  # passthrough (tenant does not redact responses)
    assert 'msn_mgw_redactions_total{kind="aws_access_key",phase="LLM_RESPONSE",tenant="t_acme"} 1' in gw.metric()

    gw.upstream.set("openai", sse=openai_sse(f"mail bob@example.com {SECRET}"))
    r = await gw.post("/v1/chat/completions", chat("hi", "gpt", stream=True), gw.svc())
    assert r.status_code == 200
    assert 'msn_mgw_redactions_total{kind="aws_access_key",phase="LLM_RESPONSE",tenant="t_acme"} 2' in gw.metric()


# ------------------------------------------------------------------ unpriced models × USD budgets
def _unpriced_config(base: str):
    cfg = make_config(base)
    models = {**cfg.models, "mystery": ModelEntry(deployments=(Deployment(provider="openai", model="mystery-model-xyz-1"),))}
    tenants = {**cfg.tenants, "t_free": TenantPolicy(budget=Budget(tokens=1_000_000))}
    return make_config(base, models=models, tenants=tenants)


async def test_unpriced_model_rejected_under_usd_budget(make_gw, upstream):
    gw = make_gw(_unpriced_config(upstream.base))
    r = await gw.post("/v1/chat/completions", chat("hi", "mystery"), gw.svc("t_acme"))  # t_acme: Budget(usd=1.0)
    assert r.status_code == 403, r.text
    assert "no price" in r.json()["error"]["message"]
    assert upstream.calls == []
    # no USD budget: allowed, metered at 0 USD (token budgets still apply)
    r = await gw.post("/v1/chat/completions", chat("hi", "mystery"), gw.svc("t_free"))
    assert r.status_code == 200, r.text
    assert gw.event_types("llm.usage_recorded")[-1]["payload"]["usd"] == 0.0


async def test_unpriced_warning_logged_once_per_model_and_metric(monkeypatch):
    from msn_model_gateway import metering
    from msn_model_gateway.metering import Usage, cost_usd
    from msn_model_gateway.routing import ModelCatalog

    cfg = _unpriced_config("http://127.0.0.1:1")
    cand = next(c for c in ModelCatalog(cfg).all_candidates() if c.logical == "mystery")
    warned: list[dict] = []
    monkeypatch.setattr(metering, "_UNPRICED_WARNED", set())
    monkeypatch.setattr(metering.log, "warning", lambda *a, **kw: warned.append(kw))
    for _ in range(3):
        assert cost_usd(cfg, cand, Usage(input_tokens=10, output_tokens=5)) == 0.0
    assert metering.is_priced(cfg, cand) is False
    assert len(warned) == 1 and warned[0]["model"] == "mystery" and warned[0]["metric"] == "chat"
    cost_usd(cfg, cand, Usage(input_tokens=10), mode="embedding")
    assert len(warned) == 2


# ------------------------------------------------------------------ credential activation approvals
async def _pending(svc: CredentialService) -> int:
    rec = await svc.set("t1", "openai", kind="openai", api_base=None, region=None, enabled=True,
                        secret="sk-pending-key-123456", actor="user:a", pending=True)
    assert rec.pending is not None
    return rec.pending.version


async def test_activation_requires_approval_in_staging_prod():
    svc = CredentialService(InMemoryCredentialStore(), load_keyring({}, "test"), ttl_s=0, require_approval=True)
    v = await _pending(svc)
    with pytest.raises(CredentialError, match="approval"):
        await svc.activate("t1", "openai", version=v, actor="user:b")
    await svc.attach_approval("t1", "openai", "ap_1")
    with pytest.raises(CredentialError, match="does not match"):
        await svc.activate("t1", "openai", version=v, actor="user:b", approval_id="ap_other")
    rec = await svc.activate("t1", "openai", version=v, actor="user:b")
    assert rec.pending is None and rec.envelope is not None


async def test_activation_with_approval_on_the_call_and_local_needs_none():
    strict = CredentialService(InMemoryCredentialStore(), load_keyring({}, "test"), ttl_s=0, require_approval=True)
    v = await _pending(strict)
    assert (await strict.activate("t1", "openai", version=v, actor="user:b", approval_id="ap_2")).pending is None
    local = CredentialService(InMemoryCredentialStore(), load_keyring({}, "test"), ttl_s=0)
    v = await _pending(local)
    assert (await local.activate("t1", "openai", version=v, actor="user:b")).pending is None


async def test_app_requires_approval_only_in_staging_prod():
    from conftest import settings
    from msn_model_gateway.app import create_app

    for env, required in (("test", False), ("prod", True), ("staging", True)):
        s = settings(env=env)
        app = create_app(s, make_config("http://127.0.0.1:1"), environ={"MSN_MODEL_GATEWAY_KEK": base64.b64encode(b"k" * 32).decode()})
        assert app.state.gateway.credentials.require_approval is required
