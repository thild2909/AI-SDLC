"""End-to-end gateway behaviour through the FastAPI app + LiteLLM Router against fake providers."""
from __future__ import annotations

import json

import pytest

from mgw_fakes import SERVICE_TOKEN, anthropic_message, anthropic_sse, chat, make_config, msg

pytestmark = pytest.mark.asyncio


# ------------------------------------------------------------------ routing by tier
async def test_tier_routes_to_first_deployment_with_provider_key_and_no_client_credential(gw):
    r = await gw.post("/v1/chat/completions", chat("hi", "msn-balanced", temperature=0.2), gw.svc())
    assert r.status_code == 200, r.text
    assert r.headers["x-msn-route"] == "anthropic/claude-sonnet-5-5"
    body = r.json()
    assert body["object"] == "chat.completion"
    assert body["choices"][0]["message"]["content"] == "hello"
    call = gw.upstream.calls_to("anthropic")[0]
    assert call.path == "/anthropic/v1/messages"
    assert call.body["model"] == "claude-sonnet-5-5"
    assert "temperature" not in call.body  # per-deployment drop_params
    assert call.headers["x-api-key"] == "sk-ant-upstream-key-000000000000"
    assert SERVICE_TOKEN not in json.dumps(call.headers)


async def test_tiers_resolve_to_different_models_and_mock_deployment(gw):
    r = await gw.post("/v1/chat/completions", chat("hi", "msn-fast"), gw.svc())
    assert r.status_code == 200, r.text
    assert r.headers["x-msn-route"] == "local/llama3.1"
    assert r.json()["choices"][0]["message"]["content"] == "mocked fast reply"
    assert gw.upstream.calls == []  # LiteLLM mock_response: no provider call
    r = await gw.post("/v1/chat/completions", chat("hi", "gpt"), gw.svc())
    assert r.headers["x-msn-route"] == "openai/gpt-4o"
    assert gw.upstream.calls_to("openai")[0].path == "/openai/v1/chat/completions"


async def test_external_alias_and_explicit_provider_model(gw):
    r = await gw.post("/v1/messages", msg("hi", "claude-sonnet-5-5-20990101"), gw.svc())
    assert r.status_code == 200, r.text
    assert r.headers["x-msn-route"] == "anthropic/claude-sonnet-5-5"
    r = await gw.post("/v1/messages", msg("hi", "secure/claude-sonnet-5-5"), gw.svc())
    assert r.headers["x-msn-route"] == "secure/claude-sonnet-5-5"
    r = await gw.post("/v1/messages", msg("hi", "nope/unknown"), gw.svc())
    assert r.status_code == 404
    assert r.json()["type"] == "error"


async def test_messages_passthrough_preserves_anthropic_shape(gw):
    r = await gw.post("/v1/messages", msg("hi", system="be brief", metadata={"user_id": "u1", "evil": "x"}), gw.svc())
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["type"] == "message" and body["content"][0]["text"] == "hello"
    assert body["usage"]["cache_read_input_tokens"] == 50
    assert not any(k.startswith("_") for k in body)
    sent = gw.upstream.calls_to("anthropic")[0].body
    assert sent["system"] == "be brief"
    assert sent.get("metadata", {}).get("evil") is None


async def test_messages_translated_to_openai_provider(gw):
    r = await gw.post("/v1/messages", msg("hi", "gpt"), gw.svc())
    assert r.status_code == 200, r.text
    assert r.json()["content"][0]["text"] == "oai ok"
    call = gw.upstream.calls_to("openai")[0]
    assert call.path == "/openai/v1/responses" and "hi" in json.dumps(call.body["input"])


async def test_client_cannot_inject_litellm_params(gw):
    r = await gw.post("/v1/chat/completions", chat("hi", "msn-balanced", api_base="http://evil.test", mock_response="pwned",
                                                    fallbacks=["openai/gpt-4o"]), gw.svc())
    assert r.status_code == 200
    assert r.json()["choices"][0]["message"]["content"] == "hello"
    assert r.headers["x-msn-route"] == "anthropic/claude-sonnet-5-5"


# ------------------------------------------------------------------ failover + posture
async def test_failover_on_transient_error_goes_to_higher_posture_in_order(gw):
    gw.upstream.set("anthropic", 529)
    r = await gw.post("/v1/messages", msg("hi", "msn-balanced"), gw.svc())
    assert r.status_code == 200, r.text
    assert r.headers["x-msn-route"] == "secure/claude-sonnet-5-5"
    assert r.headers["x-msn-failover"] == "true"
    assert [c.provider for c in gw.upstream.calls] == ["anthropic", "secure"]
    assert 'msn_mgw_failovers_total{from="anthropic",to="secure"} 1' in gw.metric()
    usage = gw.event_types("llm.usage_recorded")[0]["payload"]
    assert [a["outcome"] for a in usage["attempts"]] == ["transient", "ok"]


async def test_never_fails_over_to_lower_posture(gw):
    gw.upstream.set("anthropic", 503)
    gw.upstream.set("secure", 503)
    r = await gw.post("/v1/messages", msg("hi", "msn-balanced"), gw.svc())
    assert r.status_code == 503
    assert "retry-after" in r.headers
    assert gw.upstream.calls_to("openai") == []  # gpt (posture 10) is below the primary's 50
    assert "anthropic/claude-sonnet-5-5=transient(503)" in r.json()["error"]["message"]


async def test_posture_rule_uses_policy_primary_even_when_lower_tier_member_exists(make_gw, upstream):
    cfg = make_config(upstream.base, tiers={"msn-balanced": ("gpt", "claude-sonnet"), "msn-fast": ("mocky",), "msn-embed": ("emb",)})
    gw = make_gw(cfg)
    gw.upstream.set("openai", 500)
    r = await gw.post("/v1/chat/completions", chat("hi", "msn-balanced"), gw.svc())
    # openai (10) primary may fail over UP to anthropic (50) / secure (80)
    assert r.status_code == 200
    assert r.headers["x-msn-route"] == "anthropic/claude-sonnet-5-5"


async def test_client_error_neither_fails_over_nor_trips(gw):
    gw.upstream.set("anthropic", 400, {"type": "error", "error": {"type": "invalid_request_error", "message": "bad thing"}})
    r = await gw.post("/v1/messages", msg("hi", "msn-balanced"), gw.svc())
    assert r.status_code == 400
    assert "bad thing" in r.json()["error"]["message"]
    assert gw.upstream.calls_to("secure") == []
    assert gw.gateway.breakers.get("anthropic").state == "closed"


# ------------------------------------------------------------------ breaker
async def test_deterministic_error_trips_immediately_with_cooldown_ladder(make_gw, upstream):
    cfg = make_config(upstream.base, tiers={"msn-balanced": ("anthropic/claude-sonnet-5-5",)},
                      models={**make_config(upstream.base).models,
                              "claude-sonnet": make_config(upstream.base).models["claude-sonnet"].model_copy(
                                  update={"deployments": make_config(upstream.base).models["claude-sonnet"].deployments[:1]})})
    gw = make_gw(cfg)
    gw.upstream.set("anthropic", 401, {"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key"}})
    b = gw.gateway.breakers.get("anthropic")
    pinned = msg("hi", "anthropic/claude-sonnet-5-5")
    r = await gw.post("/v1/messages", pinned, gw.svc())
    assert r.status_code == 503
    assert b.state == "open" and b.open_until - gw.clock() == 60
    n = len(gw.upstream.calls)
    r = await gw.post("/v1/messages", pinned, gw.svc())
    assert r.status_code == 503 and int(r.headers["retry-after"]) == 60
    assert len(gw.upstream.calls) == n  # open: no upstream call
    gw.clock.advance(60)
    await gw.post("/v1/messages", pinned, gw.svc())  # half-open probe fails → 5 min
    assert b.open_until - gw.clock() == 300
    gw.clock.advance(300)
    await gw.post("/v1/messages", pinned, gw.svc())
    assert b.open_until - gw.clock() == 1800
    gw.clock.advance(1800)
    gw.upstream.set("anthropic", 200)
    r = await gw.post("/v1/messages", pinned, gw.svc())
    assert r.status_code == 200
    assert b.state == "closed" and b.trips == 0
    assert 'msn_mgw_breaker_state{provider="anthropic"} 0' in gw.metric()


async def test_transient_errors_trip_after_threshold_and_open_breaker_is_skipped(gw):
    gw.upstream.set("anthropic", 500)
    await gw.post("/v1/messages", msg(), gw.svc())
    assert gw.gateway.breakers.get("anthropic").state == "closed"
    await gw.post("/v1/messages", msg(), gw.svc())
    assert gw.gateway.breakers.get("anthropic").state == "open"
    before = len(gw.upstream.calls_to("anthropic"))
    r = await gw.post("/v1/messages", msg(), gw.svc())  # primary skipped, secure serves
    assert r.status_code == 200 and r.headers["x-msn-route"] == "secure/claude-sonnet-5-5"
    assert len(gw.upstream.calls_to("anthropic")) == before


# ------------------------------------------------------------------ tenant policy
async def test_zdr_and_region_restricted_tenant_only_reaches_compliant_deployments(gw):
    r = await gw.post("/v1/messages", msg("hi", "msn-balanced"), gw.svc("t_bank"))
    assert r.status_code == 200, r.text
    assert r.headers["x-msn-route"] == "secure/claude-sonnet-5-5"
    assert gw.upstream.calls_to("anthropic") == []  # region us not allowed
    denied = await gw.post("/v1/chat/completions", chat("hi", "openai/gpt-4o"), gw.svc("t_bank"))
    assert denied.status_code == 403
    assert "zero-data-retention" in denied.text or "region" in denied.text
    assert 'msn_mgw_policy_denials_total{reason="policy",tenant="t_bank"} 1' in gw.metric()


async def test_zdr_tenant_never_fails_over_to_non_zdr(gw):
    gw.upstream.set("secure", 503)
    r = await gw.post("/v1/chat/completions", chat("hi", "msn-balanced"), gw.svc("t_bank"))
    assert r.status_code == 503
    assert gw.upstream.calls_to("openai") == []


async def test_model_allowlist_and_max_context(gw):
    assert (await gw.post("/v1/chat/completions", chat("hi", "msn-balanced"), gw.svc("t_small"))).status_code == 200
    assert (await gw.post("/v1/chat/completions", chat("hi", "claude-sonnet"), gw.svc("t_small"))).status_code == 403
    big = await gw.post("/v1/chat/completions", chat("x" * 1000, "gpt"), gw.svc("t_small"))
    assert big.status_code == 400 and "max context" in big.text


async def test_tenant_header_required_and_unknown_tenant_denied(gw):
    assert (await gw.post("/v1/chat/completions", chat(), gw.svc(None))).status_code == 400
    assert (await gw.post("/v1/chat/completions", chat(), gw.svc("t_unknown"))).status_code == 403
    assert (await gw.post("/v1/chat/completions", chat(), {"authorization": "Bearer wrong"})).status_code == 401
    assert (await gw.post("/v1/chat/completions", chat(), {})).status_code == 401
    assert gw.upstream.calls == []


# ------------------------------------------------------------------ redaction (LLM_REQUEST / LLM_RESPONSE)
async def test_secrets_and_pii_redacted_before_provider_call(gw):
    text = "deploy with AKIAABCDEFGHIJKLMNOP and mail bob@example.com"
    r = await gw.post("/v1/messages", msg(text, system="password=hunter22secret"), gw.svc())
    assert r.status_code == 200
    assert r.headers["x-msn-redactions"] == "3"
    sent = json.dumps(gw.upstream.calls_to("anthropic")[0].body)
    for leaked in ("AKIAABCDEFGHIJKLMNOP", "bob@example.com", "hunter22secret"):
        assert leaked not in sent
    assert "[REDACTED:aws_access_key]" in sent and "[REDACTED:email]" in sent
    assert 'msn_mgw_redactions_total{kind="aws_access_key",phase="LLM_REQUEST",tenant="t_acme"} 1' in gw.metric()


async def test_redaction_on_chat_and_embeddings_and_tenant_opt_out(gw):
    await gw.post("/v1/chat/completions", chat("token ghp_abcdefghijklmnopqrstuvwxyz0123456789", "gpt"), gw.svc())
    assert "ghp_abcdef" not in json.dumps(gw.upstream.calls_to("openai")[0].body)
    r = await gw.post("/v1/embeddings", {"model": "msn-embed", "input": ["mail bob@example.com", "plain"]}, gw.svc())
    assert r.status_code == 200, r.text
    assert "bob@example.com" not in json.dumps(gw.upstream.calls_to("openai")[1].body)
    await gw.post("/v1/chat/completions", chat("mail bob@example.com", "gpt"), gw.svc("t_open"))
    assert "bob@example.com" in json.dumps(gw.upstream.calls_to("openai")[2].body)


async def test_llm_response_redaction_when_tenant_requires_it(gw):
    gw.upstream.set("anthropic", body=anthropic_message("your key is AKIAABCDEFGHIJKLMNOP"))
    r = await gw.post("/v1/messages", msg(), gw.svc("t_resp"))
    assert "AKIAABCDEFGHIJKLMNOP" not in r.text and "[REDACTED:aws_access_key]" in r.text
    r = await gw.post("/v1/messages", msg(), gw.svc("t_acme"))
    assert "AKIAABCDEFGHIJKLMNOP" in r.text  # default: counted, not rewritten
    assert 'phase="LLM_RESPONSE"' in gw.metric()


# ------------------------------------------------------------------ budgets + metering
async def test_budget_thresholds_and_deny_at_100_percent(gw):
    gw.upstream.set("anthropic", body=anthropic_message("x", {"input_tokens": 10_000, "output_tokens": 30_000}))
    h = gw.svc()
    for _ in range(3):  # 0.48 USD each → 0.48, 0.96 (50 %, 80 %), 1.44 (100 %)
        assert (await gw.post("/v1/messages", msg(), h)).status_code == 200
    blocked = await gw.post("/v1/messages", msg(), h)
    assert blocked.status_code == 429
    assert blocked.json()["error"]["type"] == "budget_exceeded"
    assert len(gw.upstream.calls) == 3
    pcts = [(e["payload"]["scope"], e["payload"]["pct"]) for e in gw.event_types("budget.threshold_reached")]
    assert pcts == [("tenant", 50), ("tenant", 80), ("tenant", 100)]
    usage = gw.event_types("llm.usage_recorded")[0]
    assert usage["tenant_id"] == "t_acme" and usage["task_id"] == "task_1"
    assert usage["payload"]["usd"] == pytest.approx(0.48)
    assert usage["schema_ref"] == "msn://events/llm.usage_recorded/v1"
    assert 'msn_llm_cost_usd_total{model="claude-sonnet",provider="anthropic",tenant="t_acme"} 1.44' in gw.metric()
    assert 'msn_mgw_policy_denials_total{reason="budget",tenant="t_acme"} 1' in gw.metric()


async def test_per_task_budget_is_independent_per_task(gw):
    h1 = gw.svc("t_task", "task_a")
    assert (await gw.post("/v1/messages", msg(), h1)).status_code == 200  # 170 tokens ≥ 150
    assert (await gw.post("/v1/messages", msg(), h1)).status_code == 429
    assert (await gw.post("/v1/messages", msg(), gw.svc("t_task", "task_b"))).status_code == 200
    scopes = {(e["payload"]["scope"], e["payload"]["pct"]) for e in gw.event_types("budget.threshold_reached")}
    assert ("task", 100) in scopes


async def test_metrics_tokens_cost_latency_errors_by_provider_model_tenant(gw):
    gw.upstream.set("anthropic", 503)
    await gw.post("/v1/messages", msg("hi", "msn-balanced"), gw.svc())
    text = (await gw.client.get("/metrics")).text
    assert 'msn_llm_tokens_total{model="claude-sonnet",provider="secure",tenant="t_acme",token_type="input"} 100' in text
    assert 'msn_llm_tokens_total{model="claude-sonnet",provider="secure",tenant="t_acme",token_type="cache_read"} 50' in text
    assert 'msn_llm_tokens_total{model="claude-sonnet",provider="secure",tenant="t_acme",token_type="output"} 20' in text
    assert 'msn_llm_cost_usd_total{model="claude-sonnet",provider="secure",tenant="t_acme"}' in text
    assert 'msn_llm_request_duration_seconds_count{model="claude-sonnet",provider="secure",tenant="t_acme"} 1' in text
    assert 'msn_llm_errors_total{kind="transient",model="claude-sonnet",provider="anthropic",tenant="t_acme"} 1' in text
    assert "# TYPE msn_llm_request_duration_seconds histogram" in text


# ------------------------------------------------------------------ streaming
async def test_anthropic_stream_passthrough_and_metered(gw):
    r = await gw.post("/v1/messages", msg(stream=True), gw.svc())
    assert r.status_code == 200, r.text
    assert r.headers["content-type"].startswith("text/event-stream")
    assert r.headers["x-msn-route"] == "anthropic/claude-sonnet-5-5"
    text = r.text
    for ev in ("message_start", "content_block_delta", "message_delta", "message_stop"):
        assert f"event: {ev}" in text
    assert '"text":"He"' in text.replace(" ", "")
    payload = gw.event_types("llm.usage_recorded")[0]["payload"]
    assert payload["stream"] is True and payload["input_tokens"] == 10 and payload["output_tokens"] == 7


async def test_stream_fails_over_before_first_byte(gw):
    gw.upstream.set("anthropic", 529)
    gw.upstream.set("secure", sse=anthropic_sse("from secure"))
    r = await gw.post("/v1/messages", msg("hi", "msn-balanced", stream=True), gw.svc())
    assert r.status_code == 200
    assert r.headers["x-msn-route"] == "secure/claude-sonnet-5-5"
    assert "from" in r.text and "secure" in r.text


async def test_chat_stream_ends_with_done_and_strips_usage_unless_requested(gw):
    r = await gw.post("/v1/chat/completions", chat("hi", "gpt", stream=True), gw.svc())
    assert r.status_code == 200
    datas = [b.removeprefix("data: ") for b in r.text.split("\n\n") if b.strip()]
    assert datas[-1] == "[DONE]"
    chunks = [json.loads(d) for d in datas[:-1]]
    assert any(c["choices"] and c["choices"][0]["delta"].get("content") == "Yo" for c in chunks)
    assert not any("usage" in c for c in chunks)
    assert gw.event_types("llm.usage_recorded")[0]["payload"]["output_tokens"] == 2
    r = await gw.post("/v1/chat/completions", chat("hi", "gpt", stream=True, stream_options={"include_usage": True}), gw.svc())
    assert '"usage"' in r.text


async def test_chat_stream_from_anthropic_provider_translated(gw):
    r = await gw.post("/v1/chat/completions", chat("hi", "msn-balanced", stream=True), gw.svc())
    assert r.status_code == 200
    content = "".join(json.loads(b[6:])["choices"][0]["delta"].get("content") or ""
                      for b in r.text.split("\n\n") if b.startswith("data: {") and json.loads(b[6:])["choices"])
    assert content == "Hello"
    assert r.text.rstrip().endswith("data: [DONE]")


# ------------------------------------------------------------------ embeddings / models / health
async def test_embeddings_route_and_meter(gw):
    r = await gw.post("/v1/embeddings", {"model": "msn-embed", "input": "hello"}, gw.svc())
    assert r.status_code == 200, r.text
    assert r.json()["data"][0]["embedding"] == [0.1, 0.2, 0.3]
    assert r.headers["x-msn-route"] == "openai/text-embedding-3-small"
    assert gw.event_types("llm.usage_recorded")[0]["payload"]["input_tokens"] == 5
    # chat models are not embedding models
    assert (await gw.post("/v1/embeddings", {"model": "msn-balanced", "input": "x"}, gw.svc())).status_code == 403


async def test_models_health_ready_metrics(gw):
    r = await gw.client.get("/v1/models", headers=gw.svc("t_bank"))
    ids = {m["id"] for m in r.json()["data"]}
    assert {"msn-balanced", "msn-frontier", "secure/claude-sonnet-5-5"} <= ids
    assert "openai/gpt-4o" not in ids  # filtered by tenant policy
    assert (await gw.client.get("/healthz")).json()["status"] == "ok"
    ready = (await gw.client.get("/readyz")).json()
    assert ready["status"] == "ready" and ready["usage_store"] == "memory"
    assert (await gw.client.get("/metrics")).status_code == 200


async def test_messages_stream_from_non_streaming_result_is_replayed_as_sse(gw):
    r = await gw.post("/v1/messages", msg("hi", "msn-fast", stream=True), gw.svc())
    assert r.status_code == 200, r.text
    events = [line[7:] for line in r.text.splitlines() if line.startswith("event: ")]
    assert events == ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]
    assert "mocked fast reply" in r.text
    assert gw.event_types("llm.usage_recorded")[0]["payload"]["output_tokens"] > 0
