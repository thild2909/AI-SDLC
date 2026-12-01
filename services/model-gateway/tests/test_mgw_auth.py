from __future__ import annotations

import base64

import pytest
from mgw_fakes import SERVICE_TOKEN, TOKEN_KEY, msg

from msn_model_gateway.auth import (
    AuthError,
    Authenticator,
    credential_from,
    mint_session_token,
    verify_session_token,
)

KEY = b"k" * 16


def test_mint_verify_roundtrip_and_key_rotation():
    tok, exp = mint_session_token(KEY, tenant_id="t1", task_id="task", session_id="s", ttl_s=600, now_s=1000, models=["msn-fast"])
    assert tok.startswith("msn_mst.") and exp == 1600
    c = verify_session_token([b"o" * 16, KEY], tok, now_s=1100)
    assert (c["tid"], c["task"], c["sid"], c["models"]) == ("t1", "task", "s", ["msn-fast"])


@pytest.mark.parametrize(("now", "keys", "reason"), [
    (1700, [KEY], "token expired"),
    (1100, [b"x" * 16], "bad signature"),
    (900, [KEY], "token not yet valid"),
])
def test_verify_rejects(now, keys, reason):
    tok, _ = mint_session_token(KEY, tenant_id="t1", task_id="task", session_id="s", ttl_s=60, now_s=1000)
    with pytest.raises(AuthError, match=reason):
        verify_session_token(keys, tok, now_s=now, leeway_s=0)


def test_ttl_cap_tamper_and_bad_ids():
    with pytest.raises(ValueError, match="ttl"):
        mint_session_token(KEY, tenant_id="t", task_id="x", session_id="s", ttl_s=7200, now_s=0)
    with pytest.raises(ValueError, match="tenant_id"):
        mint_session_token(KEY, tenant_id="bad tenant!", task_id="x", session_id="s", ttl_s=60, now_s=0)
    tok, _ = mint_session_token(KEY, tenant_id="t", task_id="x", session_id="s", ttl_s=60, now_s=0)
    prefix, body, sig = tok.split(".")
    forged = base64.urlsafe_b64encode(base64.urlsafe_b64decode(body + "==").replace(b'"t"', b'"u"')).rstrip(b"=").decode()
    with pytest.raises(AuthError, match="bad signature"):
        verify_session_token([KEY], f"{prefix}.{forged}.{sig}", now_s=10)


def test_credential_extraction():
    assert credential_from({"authorization": "Bearer abc"}) == "abc"
    assert credential_from({"authorization": "Basic " + base64.b64encode(b"sandbox:tok123").decode()}) == "tok123"
    assert credential_from({"x-api-key": "k1"}) == "k1"
    assert credential_from({}) is None


def test_service_and_session_principals():
    a = Authenticator({"svc": "orchestrator"}, [KEY])
    p = a.authenticate({"authorization": "Bearer svc", "x-msn-tenant-id": "t1", "x-msn-task-id": ""}, now_s=0)
    assert (p.kind, p.identity, p.tenant_id, p.task_id) == ("service", "orchestrator", "t1", None)
    tok, _ = mint_session_token(KEY, tenant_id="t1", task_id="task", session_id="s", ttl_s=60, now_s=0)
    s = a.authenticate({"x-api-key": tok}, now_s=10)
    assert (s.kind, s.tenant_id, s.task_id) == ("session", "t1", "task")
    with pytest.raises(AuthError) as e:
        a.authenticate({"x-api-key": tok, "x-msn-tenant-id": "t2"}, now_s=10)
    assert e.value.status == 403
    with pytest.raises(AuthError):
        a.authenticate({"authorization": "Bearer nope"}, now_s=0)
    with pytest.raises(AuthError) as e:
        a.authenticate({"authorization": "Bearer svc", "x-msn-tenant-id": "bad tenant"}, now_s=0)
    assert e.value.status == 400


# ------------------------------------------------------------------ HTTP: relay session tokens
pytestmark_async = pytest.mark.asyncio


@pytest.mark.asyncio
async def test_service_mints_scoped_token_usable_by_sandbox_cli(gw):
    r = await gw.post("/v1/relay/session-tokens", {"tenant_id": "t_acme", "task_id": "task_9", "session_id": "sess1",
                                                   "ttl_s": 99999, "models": ["msn-balanced"]}, gw.svc(task=None))
    assert r.status_code == 201, r.text
    out = r.json()
    assert out["expires_in"] == 3600 and out["token_type"] == "Bearer"
    tok = out["token"]
    # Claude Code style (x-api-key) on /v1/messages
    ok = await gw.post("/v1/messages", msg("hi", "claude-sonnet-5-5"), {"x-api-key": tok})
    assert ok.status_code == 200, ok.text
    assert tok not in str(gw.upstream.calls[-1].headers) and tok not in str(gw.upstream.calls[-1].body)
    usage = gw.event_types("llm.usage_recorded")[-1]
    assert usage["tenant_id"] == "t_acme" and usage["task_id"] == "task_9"
    # ANTHROPIC_AUTH_TOKEN style (Bearer), model outside the token scope → 403
    denied = await gw.post("/v1/chat/completions", {"model": "msn-fast", "messages": [{"role": "user", "content": "x"}]},
                           {"authorization": f"Bearer {tok}"})
    assert denied.status_code == 403 and "session token" in denied.text


@pytest.mark.asyncio
async def test_camel_case_mint_and_tenant_checks(gw):
    r = await gw.post("/v1/relay/session-tokens", {"tenantId": "t_acme", "taskId": "t1", "sessionId": "s1", "ttlSec": 120},
                      {"authorization": f"Bearer {SERVICE_TOKEN}"})
    assert r.status_code == 201 and r.json()["expires_in"] == 120
    r = await gw.post("/v1/relay/session-tokens", {"tenant_id": "t_unknown", "task_id": "t1", "session_id": "s1"},
                      {"authorization": f"Bearer {SERVICE_TOKEN}"})
    assert r.status_code == 403
    r = await gw.post("/v1/relay/session-tokens", {"tenant_id": "t_bank", "task_id": "t1", "session_id": "s1"}, gw.svc("t_acme"))
    assert r.status_code == 403  # header tenant must match
    r = await gw.post("/v1/relay/session-tokens", {"tenant_id": "t_acme"}, gw.svc())
    assert r.status_code == 400


@pytest.mark.asyncio
async def test_session_cannot_mint_embed_or_rescope_and_expires(gw):
    tok = gw.session_token(ttl_s=60)
    h = {"authorization": f"Bearer {tok}"}
    assert (await gw.post("/v1/relay/session-tokens", {"tenant_id": "t_acme", "task_id": "x", "session_id": "y"}, h)).status_code == 403
    assert (await gw.post("/v1/embeddings", {"model": "msn-embed", "input": "x"}, h)).status_code == 403
    assert (await gw.post("/v1/messages", msg(), {**h, "x-msn-tenant-id": "t_bank"})).status_code == 403
    assert (await gw.post("/v1/messages", msg(), h)).status_code == 200
    gw.clock.advance(120)
    expired = await gw.post("/v1/messages", msg(), h)
    assert expired.status_code == 401 and "expired" in expired.text
    tampered = tok[:-2] + ("AA" if not tok.endswith("AA") else "BB")
    assert (await gw.post("/v1/messages", msg(), {"x-api-key": tampered})).status_code == 401


def test_token_key_constant_matches_conftest():
    assert len(TOKEN_KEY) >= 16
