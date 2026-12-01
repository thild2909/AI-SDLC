"""respx-mocked provider + HTTP event sink; Redis store against docker compose (marked integration)."""
from __future__ import annotations

import json
import uuid

import httpx
import pytest
import respx
from mgw_fakes import make_config

from msn_model_gateway.config import Deployment, ModelEntry, ProviderConfig
from msn_model_gateway.metering import HttpEventSink, RedisUsageStore, envelope

pytestmark = pytest.mark.asyncio


async def test_openai_provider_via_respx_and_events_to_http_sink(make_gw, upstream, monkeypatch):
    monkeypatch.setenv("RESPX_OPENAI_KEY", "sk-respx-000000000000000000")
    base = make_config(upstream.base)
    cfg = base.model_copy(update={
        "providers": (*base.providers, ProviderConfig(id="openai-respx", kind="openai", api_base="https://openai.respx.test/v1",
                                                      api_key_env="RESPX_OPENAI_KEY", region="us", posture=10)),
        "models": {**base.models, "gpt-respx": ModelEntry(deployments=(Deployment(provider="openai-respx", model="gpt-4o-mini"),))},
    })
    sink = HttpEventSink("https://platform.respx.test/events")
    with respx.mock(assert_all_called=False) as rm:
        rm.route(host="127.0.0.1").pass_through()
        prov = rm.post("https://openai.respx.test/v1/chat/completions").mock(return_value=httpx.Response(200, json={
            "id": "c1", "object": "chat.completion", "created": 1, "model": "gpt-4o-mini",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "via respx"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10}}))
        events = rm.post("https://platform.respx.test/events").mock(return_value=httpx.Response(202))
        gw = make_gw(cfg, events=sink)
        r = await gw.post("/v1/chat/completions", {"model": "gpt-respx", "messages": [
            {"role": "user", "content": "my key sk-proj-abcdefghijklmnopqrstuvwx"}]}, gw.svc())
        assert r.status_code == 200, r.text
        assert r.json()["choices"][0]["message"]["content"] == "via respx"
        sent = json.loads(prov.calls[0].request.content)
        assert "sk-proj-abcdefghijklmnopqrstuvwx" not in json.dumps(sent)
        assert prov.calls[0].request.headers["authorization"] == "Bearer sk-respx-000000000000000000"
        ev = json.loads(events.calls[0].request.content)
        assert ev["event_type"] == "llm.usage_recorded" and ev["payload"]["output_tokens"] == 3
    await sink.close()


def test_envelope_shape():
    import datetime as dt

    e = envelope("budget.threshold_reached", "t1", {"pct": 80, "scope": "tenant", "dimension": "usd"}, task_id=None,
                 correlation_id="r1", now=dt.datetime(2026, 12, 1, tzinfo=dt.UTC))
    assert e["occurred_at"] == "2026-12-01T00:00:00Z" and e["actor"] == "system:model-gateway"
    assert e["idempotency_key"] == "r1:budget.threshold_reached:80tenantusd"


@pytest.mark.integration
async def test_redis_usage_store_shared_counters():
    store = RedisUsageStore("redis://:msn_dev_password@localhost:56379/0")
    try:
        if not await store.ping():
            pytest.skip("redis not reachable")
    except Exception:  # noqa: BLE001
        pytest.skip("redis not reachable")
    key = f"test:{uuid.uuid4().hex}"
    await store.add(key, 0.25, 100, 60)
    t = await store.add(key, 0.5, 50, 60)
    assert t.usd == pytest.approx(0.75) and t.tokens == 150
    assert (await store.get(key)).tokens == 150
    await store.close()
