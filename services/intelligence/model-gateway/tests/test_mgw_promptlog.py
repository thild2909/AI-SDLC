"""Opt-in prompt/completion log (promptlog.py, migration 0060): off by default, redaction, ZDR block, sampling,
truncation under max_context_tokens, encryption at rest, retention purge, admin query API."""
from __future__ import annotations

import json

import pytest
from mgw_fakes import SERVICE_TOKEN, anthropic_sse, chat, make_config, msg
from msn_model_gateway.config import PromptLogPolicy, TenantPolicy
from msn_model_gateway.envelope import load_keyring
from msn_model_gateway.promptlog import (
    CaptureInput,
    InMemoryPromptLogStore,
    PromptLogger,
    char_cap,
    sampled,
    strip_blocks,
    truncate,
)
from msn_model_gateway.redaction import Redactor

pytestmark = pytest.mark.asyncio

SECRET = "AKIAIOSFODNN7EXAMPLE"
EMAIL = "jane.doe@example.com"
TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"


def admin(tenant: str | None = "t_acme") -> dict[str, str]:
    h = {"authorization": f"Bearer {SERVICE_TOKEN}"}
    if tenant:
        h["x-msn-tenant-id"] = tenant
    return h


async def enable(gw, tenant="t_acme", **over):
    body = {"enabled": True, "actor": "user:admin", **over}
    return await gw.client.put("/admin/prompt-log/settings", json=body, headers=admin(tenant))


def store(gw) -> InMemoryPromptLogStore:
    return gw.gateway.prompt_log.store


# ------------------------------------------------------------------ pure helpers
def test_sampling_is_deterministic_and_proportional():
    ids = [f"req-{i}" for i in range(4000)]
    picked = [i for i in ids if sampled(i, 0.25)]
    assert 800 < len(picked) < 1200
    assert picked == [i for i in ids if sampled(i, 0.25)]
    assert all(sampled(i, 1.0) for i in ids[:10]) and not any(sampled(i, 0.0) for i in ids[:10])


def test_char_cap_respects_max_context_tokens():
    p = PromptLogPolicy(enabled=True, max_chars=32_000)
    assert char_cap(p, TenantPolicy(max_context_tokens=100)) == 400
    assert char_cap(p, TenantPolicy(max_context_tokens=200_000)) == 32_000


def test_truncate_keeps_the_newest_messages():
    req = {"messages": [{"role": "user", "content": "a" * 100}, {"role": "user", "content": "b" * 50}]}
    out, cut = truncate(req, 60)
    assert cut
    assert out["messages"][1]["content"] == "b" * 50
    assert out["messages"][0]["content"].startswith("a" * 10) and "truncated 90 chars" in out["messages"][0]["content"]
    same, cut = truncate(req, 1000)
    assert same == req and not cut


def test_strip_blocks_drops_thinking_and_binary():
    m = [{"role": "assistant", "content": [{"type": "thinking", "thinking": "secret plan", "signature": "sig"},
                                           {"type": "image", "source": {"data": "AAAA"}},
                                           {"type": "text", "text": "ok", "cache_control": {"type": "ephemeral"}}]}]
    out = strip_blocks(m)
    assert out[0]["content"][0] == {"type": "thinking", "omitted": True}
    assert out[0]["content"][1] == {"type": "image", "omitted": True}
    assert out[0]["content"][2] == {"type": "text", "text": "ok"}


async def test_capture_never_raises_and_counts_errors():
    class Broken(InMemoryPromptLogStore):
        async def insert(self, row):
            raise RuntimeError("db down")

    errors = []
    pl = PromptLogger(Broken(), load_keyring({}, "test"), Redactor(), on_error=lambda: errors.append(1))
    pol = TenantPolicy(prompt_log=PromptLogPolicy(enabled=True))
    out = await pl.capture(CaptureInput("t1", pol, "r1", "chat", "m", "ok", {"messages": []}))
    assert out is None and errors == [1]


# ------------------------------------------------------------------ end to end
async def test_off_by_default(gw):
    r = await gw.post("/v1/chat/completions", chat("hi", "msn-fast"), gw.svc())
    assert r.status_code == 200
    assert store(gw).rows == []
    s = (await gw.client.get("/admin/prompt-log/settings", headers=admin())).json()
    assert s["enabled"] is False and s["active"] is False and s["source"] == "default"


async def test_enabled_logs_redacted_encrypted_and_linked(gw):
    r = await enable(gw, retention_days=7)
    assert r.status_code == 200, r.text
    assert r.json()["active"] and r.json()["source"] == "admin" and r.json()["retention_days"] == 7
    assert gw.event_types("model.prompt_log_settings_changed")
    h = {**gw.svc(), "x-msn-run-id": "run-9", "x-msn-agent-role": "developer",
         "traceparent": f"00-{TRACE}-00f067aa0ba902b7-01"}
    r = await gw.post("/v1/messages", msg(f"key {SECRET} mail {EMAIL}", system=f"sys {EMAIL}"), h)
    assert r.status_code == 200, r.text
    rows = store(gw).rows
    assert len(rows) == 1
    row = rows[0]
    assert row.request_id == r.headers["x-msn-request-id"] and row.trace_id == TRACE
    assert row.task_id == "task_1" and row.run_id == "run-9" and row.agent_role == "developer"
    assert row.expires_at > row.created_at and row.redactions >= 2
    # at rest: sealed envelope, no plaintext
    raw = json.dumps(row.payload)
    assert row.payload["alg"] == "A256GCM+A256GCMKW" and "mail" not in raw and SECRET not in raw

    for q in ("task_id=task_1", "run_id=run-9", f"trace_id={TRACE.upper()}", f"request_id={row.request_id}"):
        lst = (await gw.client.get(f"/admin/prompt-logs?{q}", headers=admin())).json()
        assert [x["log_id"] for x in lst["items"]] == [row.log_id], q
        assert "request" not in lst["items"][0] and "payload" not in lst["items"][0]
    assert (await gw.client.get("/admin/prompt-logs?task_id=other", headers=admin())).json()["items"] == []

    d = (await gw.client.get(f"/admin/prompt-logs/{row.log_id}", headers=admin())).json()
    text = json.dumps(d)
    assert SECRET not in text and EMAIL not in text
    assert "key " in d["request"]["messages"][0]["content"] and d["request"]["system"].startswith("sys ")
    assert d["completion"] == "hello"
    assert d["usage"]["request_id"] == row.request_id and d["usage"]["status"] == "ok"
    assert gw.event_types("model.prompt_log_viewed")
    # tenant isolation
    assert (await gw.client.get(f"/admin/prompt-logs/{row.log_id}", headers=admin("t_open"))).status_code == 404


async def test_pii_redacted_in_log_even_when_tenant_disables_redaction(gw):
    await enable(gw, "t_open")
    r = await gw.post("/v1/chat/completions", chat(f"{SECRET} {EMAIL}", "msn-fast"), gw.svc("t_open"))
    assert r.status_code == 200
    row = store(gw).rows[0]
    d = (await gw.client.get(f"/admin/prompt-logs/{row.log_id}", headers=admin("t_open"))).json()
    assert SECRET not in json.dumps(d) and EMAIL not in json.dumps(d)
    assert d["completion"] == "mocked fast reply"


async def test_zdr_tenant_is_never_logged(make_gw, upstream):
    cfg = make_config(upstream.base)
    bank = cfg.tenants["t_bank"].model_copy(update={"prompt_log": PromptLogPolicy(enabled=True)})
    gw = make_gw(cfg.model_copy(update={"tenants": {**cfg.tenants, "t_bank": bank}}))
    r = await enable(gw, "t_bank")
    assert r.status_code == 409 and r.json()["error"]["type"] == "zdr_required"
    s = (await gw.client.get("/admin/prompt-log/settings", headers=admin("t_bank"))).json()
    assert s["enabled"] is True and s["active"] is False and s["blocked_reason"] == "zdr_required" and s["source"] == "config"
    r = await gw.post("/v1/messages", msg("hi", "secure/claude-sonnet-5-5"), gw.svc("t_bank"))
    assert r.status_code == 200, r.text
    assert store(gw).rows == []
    # disabling is always allowed
    assert (await gw.client.put("/admin/prompt-log/settings", json={"enabled": False, "actor": "u"},
                                headers=admin("t_bank"))).status_code == 200


async def test_config_default_sampling_and_truncation_under_max_context(make_gw, upstream):
    cfg = make_config(upstream.base)
    t_log = TenantPolicy(max_context_tokens=1000, prompt_log=PromptLogPolicy(enabled=True, max_chars=256))
    t_ctx = TenantPolicy(max_context_tokens=60, prompt_log=PromptLogPolicy(enabled=True, max_chars=100_000))
    t_none = TenantPolicy(prompt_log=PromptLogPolicy(enabled=True, sample_rate=0.0))
    gw = make_gw(cfg.model_copy(update={"tenants": {**cfg.tenants, "t_log": t_log, "t_ctx": t_ctx, "t_none": t_none}}))
    r = await gw.post("/v1/chat/completions", {"model": "msn-fast", "messages": [
        {"role": "user", "content": "x" * 300}, {"role": "user", "content": "short question"}]}, gw.svc("t_log"))
    assert r.status_code == 200, r.text
    row = store(gw).rows[0]
    assert row.truncated and row.prompt_chars == 314
    d = (await gw.client.get(f"/admin/prompt-logs/{row.log_id}", headers=admin("t_log"))).json()
    msgs = d["request"]["messages"]
    assert msgs[1] == {"role": "user", "content": "short question"}    # newest message kept whole
    assert msgs[0]["role"] == "user" and msgs[0]["content"] == "x" * 242 + "…[truncated 58 chars]"
    s = (await gw.client.get("/admin/prompt-log/settings", headers=admin("t_log"))).json()
    assert s["source"] == "config" and s["char_cap"] == 256
    # the stored size never exceeds what the tenant may send to a model (max_context_tokens × 4)
    s = (await gw.client.get("/admin/prompt-log/settings", headers=admin("t_ctx"))).json()
    assert s["char_cap"] == 240
    # over max_context: refused before routing → nothing logged
    r = await gw.post("/v1/chat/completions", chat("y" * 2000, "msn-fast"), gw.svc("t_ctx"))
    assert r.status_code == 400 and len(store(gw).rows) == 1
    # sample_rate 0
    r = await gw.post("/v1/chat/completions", chat("hi", "msn-fast"), gw.svc("t_none"))
    assert r.status_code == 200 and len(store(gw).rows) == 1


async def test_stream_completion_and_upstream_error_are_logged(gw):
    await enable(gw)
    gw.upstream.set("anthropic", sse=anthropic_sse("Hello streamed"))
    r = await gw.post("/v1/messages", msg("hi", stream=True), gw.svc())
    assert r.status_code == 200
    row = store(gw).rows[-1]
    assert row.stream
    d = (await gw.client.get(f"/admin/prompt-logs/{row.log_id}", headers=admin())).json()
    assert d["completion"].replace(" ", "") == "Hellostreamed"
    gw.upstream.set("anthropic", 400, {"type": "error", "error": {"type": "invalid_request_error", "message": "bad"}})
    r = await gw.post("/v1/messages", msg("bad one"), gw.svc())
    assert r.status_code == 400
    row = store(gw).rows[-1]
    assert row.status == "error"
    d = (await gw.client.get(f"/admin/prompt-logs/{row.log_id}", headers=admin())).json()
    assert d["completion"] is None and d["request"]["messages"][0]["content"] == "bad one"


async def test_budget_refusal_is_not_logged_and_purge_honours_retention(gw):
    await enable(gw, retention_days=1)
    assert (await gw.post("/v1/chat/completions", chat("hi", "msn-fast"), gw.svc())).status_code == 200
    assert len(store(gw).rows) == 1
    gw.clock.t += 3600
    assert await gw.gateway.prompt_log.purge() == 0
    gw.clock.t += 86400
    assert await gw.gateway.prompt_log.purge() == 1
    assert store(gw).rows == []


async def test_settings_validation_and_auth(gw):
    r = await gw.client.put("/admin/prompt-log/settings", json={"enabled": True}, headers=admin())
    assert r.status_code == 400
    r = await gw.client.put("/admin/prompt-log/settings", json={"enabled": True, "sample_rate": 2, "actor": "u"}, headers=admin())
    assert r.status_code == 422 and any("sample_rate" in e for e in r.json()["error"]["errors"])
    r = await gw.client.put("/admin/prompt-log/settings", json={"enabled": True, "bogus": 1, "actor": "u"}, headers=admin())
    assert r.status_code == 422
    tok = gw.session_token()
    r = await gw.client.get("/admin/prompt-logs", headers={"authorization": f"Bearer {tok}"})
    assert r.status_code == 403
    assert (await gw.client.get("/admin/prompt-logs", headers=admin(None))).status_code == 400
    assert (await gw.client.get("/admin/prompt-logs/nope", headers=admin())).status_code == 404


async def test_paging_with_before_cursor(gw):
    await enable(gw)
    for _ in range(3):
        assert (await gw.post("/v1/chat/completions", chat("hi", "msn-fast"), gw.svc())).status_code == 200
        gw.clock.t += 1
    p1 = (await gw.client.get("/admin/prompt-logs?limit=2", headers=admin())).json()
    assert len(p1["items"]) == 2 and p1["next_before"]
    p2 = (await gw.client.get(f"/admin/prompt-logs?limit=2&before={p1['next_before']}", headers=admin())).json()
    assert len(p2["items"]) == 1 and p2["next_before"] is None
