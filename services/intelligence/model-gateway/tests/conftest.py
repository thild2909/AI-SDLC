from __future__ import annotations

import os
from collections.abc import AsyncIterator, Callable, Iterator
from dataclasses import dataclass
from typing import Any

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

import httpx
import litellm
import pytest
from mgw_fakes import SERVICE_TOKEN, TEST_KEYS, TOKEN_KEY, FakeClock, FakeUpstream, make_config

from msn_model_gateway.app import create_app
from msn_model_gateway.auth import mint_session_token
from msn_model_gateway.config import GatewayConfig
from msn_model_gateway.gateway import Gateway
from msn_model_gateway.metering import InMemoryUsageStore, MemoryEventSink
from msn_model_gateway.settings import Settings

litellm.disable_aiohttp_transport = True
litellm.suppress_debug_info = True





@pytest.fixture(scope="session")
def upstream_server() -> Iterator[FakeUpstream]:
    srv = FakeUpstream().start()
    yield srv
    srv.stop()


@pytest.fixture
def upstream(upstream_server: FakeUpstream) -> FakeUpstream:
    upstream_server.behaviours.clear()
    upstream_server.calls.clear()
    return upstream_server


@pytest.fixture(autouse=True)
def provider_keys(monkeypatch: pytest.MonkeyPatch) -> None:
    for k, v in TEST_KEYS.items():
        monkeypatch.setenv(k, v)


@dataclass
class GW:
    client: httpx.AsyncClient
    gateway: Gateway
    events: MemoryEventSink
    clock: FakeClock
    usage: InMemoryUsageStore
    upstream: FakeUpstream

    def svc(self, tenant: str | None = "t_acme", task: str | None = "task_1") -> dict[str, str]:
        h = {"authorization": f"Bearer {SERVICE_TOKEN}"}
        if tenant:
            h["x-msn-tenant-id"] = tenant
        if task:
            h["x-msn-task-id"] = task
        return h

    def session_token(self, tenant: str = "t_acme", task: str = "task_1", ttl_s: int = 900, models: list[str] | None = None) -> str:
        tok, _ = mint_session_token(TOKEN_KEY.encode(), tenant_id=tenant, task_id=task, session_id="s1", ttl_s=ttl_s,
                                    now_s=int(self.clock()), models=models)
        return tok

    async def post(self, path: str, body: dict[str, Any], headers: dict[str, str]) -> httpx.Response:
        return await self.client.post(path, json=body, headers=headers)

    def metric(self) -> str:
        return self.gateway.metrics.registry.render()

    def event_types(self, t: str) -> list[dict[str, Any]]:
        return [e for e in self.events.events if e["event_type"] == t]


def settings(**over: Any) -> Settings:
    base = {"env": "test", "model_gateway_service_tokens": f"tests:{SERVICE_TOKEN}", "model_gateway_token_keys": TOKEN_KEY,
            "model_gateway_redis_enabled": False, "guard_addr": None, "model_gateway_httpx_transport": True}
    base.update(over)
    return Settings(**base)


@pytest.fixture
async def make_gw(upstream: FakeUpstream) -> AsyncIterator[Callable[..., GW]]:
    clients: list[httpx.AsyncClient] = []

    def factory(config: GatewayConfig | None = None, **kw: Any) -> GW:
        clock, usage = FakeClock(), InMemoryUsageStore()
        events = MemoryEventSink()
        sink = kw.pop("events", None)
        app = create_app(settings(), config or make_config(upstream.base), usage=usage, events=sink or events, clock=clock, **kw)
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://gw.test", timeout=30)
        clients.append(client)
        return GW(client, app.state.gateway, events, clock, usage, upstream)

    yield factory
    for c in clients:
        await c.aclose()


@pytest.fixture
def gw(make_gw: Callable[..., GW]) -> GW:
    return make_gw()

