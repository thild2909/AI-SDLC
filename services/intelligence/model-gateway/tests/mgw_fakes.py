"""Test doubles: a local fake provider server (Anthropic /v1/messages, OpenAI /chat/completions + /embeddings),
a fake clock and the shared test configuration. No real provider is ever called.

LiteLLM 1.111 serves Anthropic Messages through its native (Rust) HTTP client, which respx cannot intercept, so
provider behaviour is simulated by an in-process HTTP server on 127.0.0.1. respx is used for httpx-only paths.
"""
from __future__ import annotations

import json
import threading
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from msn_model_gateway.config import (
    Budget,
    BreakerConfig,
    Deployment,
    GatewayConfig,
    ModelEntry,
    Price,
    ProviderConfig,
    TenantPolicy,
)


def anthropic_message(text: str = "hello", usage: dict[str, int] | None = None) -> dict[str, Any]:
    return {"id": "msg_1", "type": "message", "role": "assistant", "model": "claude-sonnet-5-5",
            "content": [{"type": "text", "text": text}], "stop_reason": "end_turn", "stop_sequence": None,
            "usage": usage or {"input_tokens": 100, "output_tokens": 20, "cache_read_input_tokens": 50}}


def anthropic_sse(text: str = "Hello", input_tokens: int = 10, output_tokens: int = 7) -> list[str]:
    ms = {"type": "message_start", "message": {"id": "msg_9", "type": "message", "role": "assistant", "model": "claude-sonnet-5-5",
                                                "content": [], "stop_reason": None, "stop_sequence": None,
                                                "usage": {"input_tokens": input_tokens, "output_tokens": 1}}}
    half = len(text) // 2
    return [
        f"event: message_start\ndata: {json.dumps(ms)}\n\n",
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        f'event: content_block_delta\ndata: {json.dumps({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text[:half]}})}\n\n',
        f'event: content_block_delta\ndata: {json.dumps({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text[half:]}})}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        f'event: message_delta\ndata: {json.dumps({"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": output_tokens}})}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]


def openai_completion(text: str = "oai ok", prompt: int = 3, completion: int = 1) -> dict[str, Any]:
    return {"id": "chatcmpl-1", "object": "chat.completion", "created": 1, "model": "gpt-4o",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion}}


def openai_sse(text: str = "Yo") -> list[str]:
    base = {"id": "chatcmpl-2", "object": "chat.completion.chunk", "created": 1, "model": "gpt-4o"}
    return [
        f"data: {json.dumps({**base, 'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': text}, 'finish_reason': None}]})}\n\n",
        f"data: {json.dumps({**base, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]})}\n\n",
        f"data: {json.dumps({**base, 'choices': [], 'usage': {'prompt_tokens': 4, 'completion_tokens': 2, 'total_tokens': 6}})}\n\n",
        "data: [DONE]\n\n",
    ]


@dataclass
class Behaviour:
    status: int = 200
    body: Any = None  # dict → JSON; None → default per endpoint
    sse: list[str] | None = None


@dataclass
class Call:
    provider: str
    path: str
    headers: dict[str, str]
    body: dict[str, Any]


@dataclass
class FakeUpstream:
    """Routes: http://127.0.0.1:<port>/<provider-id>/... ; behaviour programmable per provider id."""

    behaviours: dict[str, Behaviour] = field(default_factory=dict)
    calls: list[Call] = field(default_factory=list)
    base: str = ""

    def start(self) -> FakeUpstream:
        fake = self

        class H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a: Any) -> None:
                pass

            def _send(self, status: int, data: bytes, ctype: str) -> None:
                self.send_response(status)
                self.send_header("content-type", ctype)
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self) -> None:  # noqa: N802
                n = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(n) if n else b"{}"
                try:
                    body = json.loads(raw)
                except ValueError:
                    body = {}
                pid = self.path.strip("/").split("/", 1)[0]
                fake.calls.append(Call(pid, self.path, {k.lower(): v for k, v in self.headers.items()}, body))
                b = fake.behaviours.get(pid, Behaviour())
                if b.status != 200:
                    err = b.body or {"type": "error", "error": {"type": "api_error", "message": f"upstream says {b.status}"}}
                    return self._send(b.status, json.dumps(err).encode(), "application/json")
                if self.path.endswith("/embeddings"):
                    return self._send(200, json.dumps(b.body or {"object": "list", "model": "text-embedding-3-small",
                                                                 "data": [{"object": "embedding", "index": i, "embedding": [0.1, 0.2, 0.3]}
                                                                          for i, _ in enumerate(body.get("input") if isinstance(body.get("input"), list) else [1])],
                                                                 "usage": {"prompt_tokens": 5, "total_tokens": 5}}).encode(), "application/json")
                if self.path.endswith("/responses"):  # LiteLLM bridges Anthropic Messages → OpenAI Responses API
                    return self._send(200, json.dumps(b.body or {
                        "id": "resp_1", "object": "response", "created_at": 1, "status": "completed", "model": "gpt-4o",
                        "output": [{"type": "message", "id": "m1", "status": "completed", "role": "assistant",
                                    "content": [{"type": "output_text", "text": "oai ok", "annotations": []}]}],
                        "usage": {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4}}).encode(), "application/json")
                is_anthropic = self.path.endswith("/v1/messages")
                if body.get("stream"):
                    frames = b.sse or (anthropic_sse() if is_anthropic else openai_sse())
                    return self._send(200, "".join(frames).encode(), "text/event-stream")
                default = anthropic_message() if is_anthropic else openai_completion()
                return self._send(200, json.dumps(b.body or default).encode(), "application/json")

        self._srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.base = f"http://127.0.0.1:{self._srv.server_address[1]}"
        threading.Thread(target=self._srv.serve_forever, daemon=True).start()
        return self

    def stop(self) -> None:
        self._srv.shutdown()
        self._srv.server_close()

    def set(self, provider: str, status: int = 200, body: Any = None, sse: list[str] | None = None) -> None:
        self.behaviours[provider] = Behaviour(status, body, sse)

    def calls_to(self, provider: str) -> list[Call]:
        return [c for c in self.calls if c.provider == provider]


class FakeClock:
    def __init__(self, t: float = 1_796_083_200.0) -> None:  # 2026-12-01T00:00:00Z
        self.t = t

    def __call__(self) -> float:
        return self.t

    def advance(self, s: float) -> None:
        self.t += s


TEST_KEYS = {"TEST_ANTHROPIC_KEY": "sk-ant-upstream-key-000000000000", "TEST_SECURE_KEY": "sk-ant-secure-key-0000000000000",
             "TEST_OPENAI_KEY": "sk-openai-upstream-0000000000000"}


def make_config(base: str, **over: Any) -> GatewayConfig:
    providers = (
        ProviderConfig(id="anthropic", kind="anthropic", api_base=f"{base}/anthropic", api_key_env="TEST_ANTHROPIC_KEY",
                       region="us", zdr=True, posture=50),
        ProviderConfig(id="secure", kind="anthropic", api_base=f"{base}/secure", api_key_env="TEST_SECURE_KEY",
                       region="us-east-1", zdr=True, posture=80),
        ProviderConfig(id="openai", kind="openai", api_base=f"{base}/openai/v1", api_key_env="TEST_OPENAI_KEY",
                       region="us", zdr=False, posture=10),
        ProviderConfig(id="local", kind="ollama", api_base=f"{base}/local", region="local", zdr=True, posture=100),
    )
    models = {
        "claude-sonnet": ModelEntry(context_window=200_000, deployments=(
            Deployment(provider="anthropic", model="claude-sonnet-5-5", drop_params=("temperature",)),
            Deployment(provider="secure", model="claude-sonnet-5-5"))),
        "gpt": ModelEntry(deployments=(Deployment(provider="openai", model="gpt-4o"),)),
        "mocky": ModelEntry(deployments=(Deployment(provider="local", model="llama3.1", litellm_params={"mock_response": "mocked fast reply"}),)),
        "emb": ModelEntry(mode="embedding", deployments=(Deployment(provider="openai", model="text-embedding-3-small"),)),
    }
    data: dict[str, Any] = dict(
        providers=providers, models=models,
        tiers={"msn-balanced": ("claude-sonnet", "gpt"), "msn-fast": ("mocky",), "msn-frontier": ("claude-sonnet",),
               "msn-embed": ("emb",)},
        model_aliases={"claude-*sonnet*": "msn-balanced"},
        prices={"claude-sonnet": Price(input_per_1m=3, output_per_1m=15, cached_input_per_1m=0.3),
                "openai/gpt-4o": Price(input_per_1m=2.5, output_per_1m=10), "emb": Price(input_per_1m=0.02),
                "mocky": Price(input_per_1m=0.0, output_per_1m=0.0)},  # local model: explicitly free (cf. defaults.py)
        tenants={
            "t_acme": TenantPolicy(max_context_tokens=100_000, budget=Budget(usd=1.0)),
            "t_bank": TenantPolicy(zdr_required=True, allowed_regions=("us-east-1",)),
            "t_small": TenantPolicy(max_context_tokens=50, allowed_models=("gpt",)),
            "t_task": TenantPolicy(task_budget=Budget(tokens=150)),
            "t_resp": TenantPolicy(redact_response=True),
            "t_open": TenantPolicy(redact_secrets=False, redact_pii=False),
        },
        breaker=BreakerConfig(transient_threshold=2, cooldown_ladder_s=(60.0, 300.0, 1800.0)),
    )
    data.update(over)
    return GatewayConfig(**data)


def msg(text: str = "Hi there", model: str = "anthropic/claude-sonnet-5-5", **extra: Any) -> dict[str, Any]:
    return {"model": model, "max_tokens": 100, "messages": [{"role": "user", "content": text}], **extra}


def chat(text: str = "Hi there", model: str = "msn-balanced", **extra: Any) -> dict[str, Any]:
    return {"model": model, "messages": [{"role": "user", "content": text}], **extra}


SERVICE_TOKEN = "svc-token-test-0123456789"
TOKEN_KEY = "test-session-key-0123456789abcdef"
