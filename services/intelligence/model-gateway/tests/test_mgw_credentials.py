"""Provider credentials: envelope encryption (NIST + cross-language with platform src/admin/crypto.ts), write-only views,
runtime use of stored keys with env fallback, pending (approval-gated) changes, test calls, validation, audit events."""
from __future__ import annotations

import base64
import json

import pytest

from mgw_fakes import SERVICE_TOKEN, chat
from msn_model_gateway.envelope import DEV_KEK, EnvelopeError, Keyring, _py_gcm, load_keyring, open_envelope, seal

# ------------------------------------------------------------------ envelope
NIST_K = bytes.fromhex("feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308")
NIST_IV = bytes.fromhex("cafebabefacedbaddecaf888")
NIST_P = bytes.fromhex("d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39")
NIST_A = bytes.fromhex("feedfacedeadbeeffeedfacedeadbeefabaddad2")
NIST_C = "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662"
NIST_T = "76fc6ece0f4e1768cddf8853bb2d551b"
#: produced by platform `seal(loadKeyring({MSN_ENV:'test'}), 't_x', 'model-provider:openai', 'sk-cross-language-0001')`
NODE_ENVELOPE = {"v": 1, "alg": "A256GCM+A256GCMKW", "kid": "dev-kek", "wrappedDek": "ALAMFb0zST_F92txGUKnT1EaEXSnviPEa12zbqh2dxA",
                 "dekIv": "ULEnRb_RzHb8ItHZ", "dekTag": "p04TV3vCykSXq-GTN4lZpw", "iv": "RG9MRqXtMyD5jK-D",
                 "tag": "obb4E9i5EkE9ZJ-gBakHIg", "ct": "5TOXdjOwVF2haePRhInkBkxaRRVZ-Q"}


def test_pure_python_gcm_matches_nist_vector_and_rejects_tampering():
    ct, tag = _py_gcm(NIST_K, NIST_IV, NIST_P, NIST_A, None)
    assert (ct.hex(), tag.hex()) == (NIST_C, NIST_T)
    assert _py_gcm(NIST_K, NIST_IV, ct, NIST_A, tag)[0] == NIST_P
    with pytest.raises(EnvelopeError):
        _py_gcm(NIST_K, NIST_IV, ct, NIST_A + b"x", tag)


def test_envelope_interoperates_with_the_platform_scheme():
    ring = load_keyring({}, "test")
    assert ring.active_kid == "dev-kek" and ring.keys["dev-kek"] == DEV_KEK
    assert open_envelope(ring, "t_x", "model-provider:openai", NODE_ENVELOPE) == "sk-cross-language-0001"
    # AAD binds tenant and provider: a copied envelope does not open elsewhere
    with pytest.raises(EnvelopeError):
        open_envelope(ring, "t_other", "model-provider:openai", NODE_ENVELOPE)
    with pytest.raises(EnvelopeError):
        open_envelope(ring, "t_x", "model-provider:anthropic", NODE_ENVELOPE)
    env = seal(ring, "t1", "model-provider:x", "sk-secret-value")
    assert "sk-secret-value" not in json.dumps(env) and open_envelope(ring, "t1", "model-provider:x", env) == "sk-secret-value"


def test_keyring_rotation_and_prod_requirements():
    k1, k2 = base64.b64encode(b"1" * 32).decode(), base64.b64encode(b"2" * 32).decode()
    old = Keyring("k1", {"k1": b"1" * 32})
    env = seal(old, "t", "p", "secret-1234")
    ring = load_keyring({"MSN_MODEL_GATEWAY_KEK": k2, "MSN_MODEL_GATEWAY_KEK_ID": "k2", "MSN_MODEL_GATEWAY_KEK_PREVIOUS": f"k1:{k1}"}, "prod")
    assert ring.active_kid == "k2" and open_envelope(ring, "t", "p", env) == "secret-1234"
    assert seal(ring, "t", "p", "x" * 8)["kid"] == "k2"
    with pytest.raises(EnvelopeError):
        load_keyring({}, "prod")
    with pytest.raises(EnvelopeError):
        load_keyring({"MSN_MODEL_GATEWAY_KEK": base64.b64encode(b"short").decode()}, "local")
    assert load_keyring({"MSN_ADMIN_KEK": k1, "MSN_ADMIN_KEK_ID": "adm"}, "prod").active_kid == "adm"  # shared admin KEK


# ------------------------------------------------------------------ admin API + runtime
def admin(tenant="t_acme"):
    return {"authorization": f"Bearer {SERVICE_TOKEN}", "x-msn-tenant-id": tenant}


async def put(gw, pid, body, tenant="t_acme"):
    return await gw.client.put(f"/admin/providers/{pid}", json={"actor": "user:admin", **body}, headers=admin(tenant))


async def act(gw, pid, action, body=None, tenant="t_acme"):
    return await gw.client.post(f"/admin/providers/{pid}/{action}", json={"actor": "user:admin", **(body or {})}, headers=admin(tenant))


async def test_stored_key_is_write_only_and_wins_over_env(gw):
    r = await put(gw, "openai", {"kind": "openai", "secret": "sk-stored-openai-123456"})
    assert r.status_code == 200, r.text
    v = r.json()
    assert v["hasCredential"] and v["source"] == "store" and v["credentialUpdatedAt"] and v["providerId"] == "openai"
    listing = (await gw.client.get("/admin/providers", headers=admin())).text
    assert "sk-stored-openai-123456" not in listing and "sk-stored" not in r.text
    row = gw.gateway.credentials.store.rows[("t_acme", "openai")]
    assert "sk-stored-openai-123456" not in json.dumps(row.envelope)
    await gw.post("/v1/chat/completions", chat("hi", "gpt"), gw.svc())
    assert gw.upstream.calls_to("openai")[-1].headers["authorization"] == "Bearer sk-stored-openai-123456"
    # another tenant still uses the env key
    await gw.post("/v1/chat/completions", chat("hi", "gpt"), gw.svc("t_resp"))
    assert gw.upstream.calls_to("openai")[-1].headers["authorization"] == "Bearer sk-openai-upstream-0000000000000"
    # clear → env fallback
    assert (await act(gw, "openai", "clear")).json()["hasCredential"] is False
    gw.gateway.credentials.invalidate("t_acme")
    await gw.post("/v1/chat/completions", chat("hi", "gpt"), gw.svc())
    assert gw.upstream.calls_to("openai")[-1].headers["authorization"] == "Bearer sk-openai-upstream-0000000000000"
    kinds = [e["payload"]["action"] for e in gw.event_types("model.provider_credential_changed")]
    assert kinds == ["set", "clear"]
    assert all("sk-" not in json.dumps(e) for e in gw.events.events)


async def test_pending_change_only_applies_after_activation(gw):
    r = await put(gw, "openai", {"kind": "openai", "secret": "sk-pending-key-99999", "pending": True})
    v = r.json()
    assert v["pending"]["op"] == "set" and v["hasCredential"] is False
    await gw.post("/v1/chat/completions", chat("hi", "gpt"), gw.svc())
    assert gw.upstream.calls_to("openai")[-1].headers["authorization"].endswith("0000000000000")  # still env
    assert (await act(gw, "openai", "approval", {"approval_id": "ap_1"})).json()["pending"]["approvalId"] == "ap_1"
    assert (await act(gw, "openai", "activate", {"version": 99})).status_code == 409
    a = await act(gw, "openai", "activate", {"version": v["pending"]["version"]})
    assert a.status_code == 200 and a.json()["hasCredential"] and a.json()["pending"] is None
    await gw.post("/v1/chat/completions", chat("hi", "gpt"), gw.svc())
    assert gw.upstream.calls_to("openai")[-1].headers["authorization"] == "Bearer sk-pending-key-99999"
    # pending clear, then discard keeps the active key
    assert (await act(gw, "openai", "clear", {"pending": True})).json()["pending"]["op"] == "clear"
    d = (await act(gw, "openai", "discard")).json()
    assert d["hasCredential"] and d["pending"] is None


@pytest.mark.parametrize(("pid", "body", "needle"), [
    ("my-bedrock", {"kind": "bedrock", "region": "us-east-1", "secret": "AKIA-plain"}, "structured secret"),
    ("my-bedrock", {"kind": "bedrock", "secret": {"accessKeyId": "a", "secretAccessKey": "b"}}, "region"),
    ("my-azure", {"kind": "azure", "secret": "azure-key-123456"}, "apiBase"),
    ("my-ollama", {"kind": "ollama", "secret": "nope-1234567"}, "needs no secret"),
    ("x", {"kind": "cohere", "secret": "abcdefgh123"}, "unsupported provider kind"),
    ("openai", {"kind": "anthropic", "secret": "abcdefgh123"}, "is a openai provider"),
    ("ds", {"kind": "deepseek", "secret": "short"}, "API key string"),
])
async def test_validation(gw, pid, body, needle):
    r = await put(gw, pid, body)
    assert r.status_code == 422 and needle in r.json()["error"]["message"]


async def test_new_provider_kinds_and_structured_bedrock_secret(gw):
    r = await put(gw, "my-bedrock", {"kind": "bedrock", "region": "eu-west-1", "secret": {"accessKeyId": "AKIAEXAMPLEKEY01", "secretAccessKey": "s3cr3t-value"}})
    assert r.status_code == 200 and r.json()["region"] == "eu-west-1" and r.json()["hasCredential"]
    assert (await put(gw, "deepseek", {"kind": "deepseek", "secret": "sk-deepseek-1234"})).json()["kind"] == "deepseek"
    assert (await put(gw, "local-ollama", {"kind": "ollama", "api_base": "http://localhost:11434"})).json()["hasCredential"]
    rt = await gw.gateway.runtime("t_acme")
    p = {x.id: x for x in rt.cfg.providers}
    assert p["my-bedrock"].litellm_params["aws_access_key_id"] == "AKIAEXAMPLEKEY01" and p["deepseek"].kind == "deepseek"
    views = {v["providerId"]: v for v in (await gw.client.get("/admin/providers", headers=admin())).json()["providers"]}
    assert "s3cr3t" not in json.dumps(views) and {"my-bedrock", "deepseek", "openai", "anthropic"} <= set(views)


async def test_test_call_through_litellm_and_with_fake(gw):
    await put(gw, "openai", {"kind": "openai", "secret": "sk-stored-openai-123456"})
    r = await act(gw, "openai", "test")
    assert r.status_code == 200 and r.json()["lastTest"]["ok"] is True, r.text  # real LiteLLM → fake upstream
    assert gw.upstream.calls_to("openai")[-1].headers["authorization"] == "Bearer sk-stored-openai-123456"

    async def failing(router, dep):
        raise RuntimeError("401 invalid api key")

    gw.gateway.provider_tester = failing
    t = (await act(gw, "openai", "test")).json()["lastTest"]
    assert t["ok"] is False and "invalid api key" in t["detail"] and t["latencyMs"] >= 0
    assert gw.gateway.credentials.store.rows[("t_acme", "openai")].last_test["ok"] is False
    assert (await act(gw, "deepseek", "test")).json()["lastTest"]["ok"] is False  # no deployment for an unknown provider


async def test_admin_provider_api_requires_service_token(gw):
    assert (await gw.client.get("/admin/providers")).status_code == 401
    tok = gw.session_token()
    assert (await gw.client.get("/admin/providers", headers={"authorization": f"Bearer {tok}"})).status_code == 403


async def test_test_result_is_persisted_and_listed_even_for_env_only_providers(gw):
    """Regression (Settings UI): after `test`, `list` must return lastTest {ok, detail, latencyMs, at}."""
    r = await act(gw, "openai", "test")  # env key only, no stored credential
    assert r.json()["lastTest"]["ok"] is True
    gw.gateway.credentials.invalidate("t_acme")
    listed = {v["providerId"]: v for v in (await gw.client.get("/admin/providers", headers=admin())).json()["providers"]}
    lt = listed["openai"]["lastTest"]
    assert lt is not None and lt["ok"] is True and set(lt) == {"ok", "detail", "latencyMs", "at"}
    assert listed["openai"]["hasCredential"] is False and listed["openai"]["enabled"] is True
    # the settings-only row never changes routing: the env key is still used
    await gw.post("/v1/chat/completions", chat("hi", "gpt"), gw.svc())
    assert gw.upstream.calls_to("openai")[-1].headers["authorization"] == "Bearer sk-openai-upstream-0000000000000"
    # and survives a later credential set (last test kept until the next test)
    await put(gw, "openai", {"kind": "openai", "secret": "sk-stored-openai-123456"})
    again = {v["providerId"]: v for v in (await gw.client.get("/admin/providers", headers=admin())).json()["providers"]}
    assert again["openai"]["lastTest"]["ok"] is True
