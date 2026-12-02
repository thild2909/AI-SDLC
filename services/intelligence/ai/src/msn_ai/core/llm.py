"""LLM access for the intelligence service.

- Production/dev: every call goes through the MSN Model Gateway (OpenAI-compatible endpoint backed by LiteLLM,
  services/intelligence/model-gateway) with a tenant-scoped token. Agents never hold provider keys.
- Tests/offline: `FakeLLM` returns scripted or schema-valid structured outputs deterministically.

Structured output: callers pass a Pydantic model; the result is validated (and re-asked once on validation error).
DSPy programs obtain an `dspy.LM` configured against the same gateway via `dspy_lm()`.
"""
from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol, TypeVar

from pydantic import BaseModel, ValidationError

from .settings import Settings, get_settings

T = TypeVar("T", bound=BaseModel)


@dataclass(frozen=True)
class Message:
    role: str  # system | user | assistant
    content: str


@dataclass(frozen=True)
class LLMRequest:
    messages: Sequence[Message]
    model_tier: str = "balanced"  # fast | balanced | frontier  (resolved to a concrete model by the gateway)
    tenant_id: str = ""
    task_id: str = ""
    temperature: float = 0.0
    max_tokens: int = 2048
    response_format: dict[str, Any] | None = None
    #: usage-ledger attribution (Model Gateway `x-msn-agent-role` / `x-msn-project-id`); optional
    agent_role: str = ""
    project_id: str = ""


@dataclass
class LLMResponse:
    text: str
    model: str
    tokens_in: int = 0
    tokens_out: int = 0
    usd: float = 0.0


class LLMClient(Protocol):
    def complete(self, req: LLMRequest) -> LLMResponse: ...


class GatewayLLM:
    """OpenAI-compatible chat completions against the MSN Model Gateway (litellm under the hood)."""

    def __init__(self, settings: Settings | None = None) -> None:
        self._s = settings or get_settings()

    def complete(self, req: LLMRequest) -> LLMResponse:
        """One gateway call in span `llm.complete` (tier, model, tokens, cost, latency, outcome — never message
        text) + the msn_ai_llm_* metrics."""
        from .telemetry import llm_call

        with llm_call(req.model_tier, tenant_id=req.tenant_id, task_id=req.task_id, agent_role=req.agent_role,
                      max_tokens=req.max_tokens, structured=req.response_format is not None) as rec:
            out = self._complete(req)
            rec.done(out.model, out.tokens_in, out.tokens_out, out.usd)
            return out

    def _complete(self, req: LLMRequest) -> LLMResponse:
        import litellm

        resp = litellm.completion(
            model=f"openai/msn-{req.model_tier}",
            api_base=self._s.model_gateway_url.rstrip("/") + "/v1",
            api_key=self._s.model_gateway_token.get_secret_value(),
            messages=[{"role": m.role, "content": m.content} for m in req.messages],
            temperature=req.temperature,
            max_tokens=req.max_tokens,
            response_format=req.response_format,
            extra_headers={"x-msn-tenant-id": req.tenant_id, "x-msn-task-id": req.task_id,
                           **({"x-msn-agent-role": req.agent_role} if req.agent_role else {}),
                           **({"x-msn-project-id": req.project_id} if req.project_id else {})},
        )
        usage = getattr(resp, "usage", None)
        hidden = getattr(resp, "_hidden_params", None)
        cost = hidden.get("response_cost") if isinstance(hidden, dict) else None
        return LLMResponse(
            text=resp.choices[0].message.content or "",
            model=getattr(resp, "model", req.model_tier),
            tokens_in=getattr(usage, "prompt_tokens", 0) or 0,
            tokens_out=getattr(usage, "completion_tokens", 0) or 0,
            usd=float(cost) if isinstance(cost, int | float) else 0.0,  # litellm's estimate when it can price the model
        )


@dataclass
class FakeLLM:
    """Deterministic test double. `script` maps a substring of the last user message → reply (str or dict)."""

    script: dict[str, Any] = field(default_factory=dict)
    default: Any = ""
    handler: Callable[[LLMRequest], Any] | None = None
    calls: list[LLMRequest] = field(default_factory=list)

    def complete(self, req: LLMRequest) -> LLMResponse:
        self.calls.append(req)
        reply: Any
        if self.handler is not None:
            reply = self.handler(req)
        else:
            last = req.messages[-1].content if req.messages else ""
            reply = next((v for k, v in self.script.items() if k in last), self.default)
        text = reply if isinstance(reply, str) else json.dumps(reply)
        return LLMResponse(text=text, model="fake", tokens_in=len(str(req.messages)) // 4, tokens_out=len(text) // 4)


def structured(llm: LLMClient, req: LLMRequest, schema: type[T], retries: int = 1) -> T:
    """Ask for JSON matching `schema`; validate with Pydantic; re-ask with the validation error once."""
    schema_json = json.dumps(schema.model_json_schema())
    msgs = list(req.messages) + [Message("system", f"Respond ONLY with JSON matching this JSON Schema:\n{schema_json}")]
    last_err: Exception | None = None
    for _ in range(retries + 1):
        resp = llm.complete(LLMRequest(**{**req.__dict__, "messages": msgs, "response_format": {"type": "json_object"}}))
        try:
            return schema.model_validate_json(_extract_json(resp.text))
        except (ValidationError, ValueError) as exc:  # noqa: PERF203
            last_err = exc
            msgs = msgs + [Message("assistant", resp.text), Message("user", f"Invalid: {exc}. Return corrected JSON only.")]
    raise ValueError(f"structured output failed for {schema.__name__}: {last_err}")


def _extract_json(text: str) -> str:
    t = text.strip()
    if t.startswith("```"):
        t = t.strip("`")
        t = t[t.find("\n") + 1 :] if "\n" in t else t
    start = min([i for i in (t.find("{"), t.find("[")) if i >= 0], default=-1)
    if start < 0:
        raise ValueError("no JSON object in response")
    return t[start:]


def default_llm(settings: Settings | None = None) -> LLMClient:
    s = settings or get_settings()
    return FakeLLM() if s.llm_mode == "fake" else GatewayLLM(s)


def dspy_lm(settings: Settings | None = None, tier: str = "balanced") -> Any:
    """dspy.LM bound to the MSN Model Gateway (used by DSPy programs in product/evaluation)."""
    import dspy

    s = settings or get_settings()
    return dspy.LM(
        # the Model Gateway serves OpenAI chat completions (not the Responses API dspy picks by default for openai/*)
        f"openai/msn-{tier}", model_type="chat", api_base=s.model_gateway_url.rstrip("/") + "/v1",
        api_key=s.model_gateway_token.get_secret_value(), cache=False, num_retries=1,
        # DSPy programs run outside a tenant request context: attribute their usage to the service tenant
        extra_headers={"x-msn-tenant-id": s.llm_service_tenant},
    )
