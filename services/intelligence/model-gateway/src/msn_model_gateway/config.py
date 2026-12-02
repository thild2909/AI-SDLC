"""Typed Model Gateway configuration (docs/04 §6). Behaviour is code: Pydantic models with Python defaults
(`defaults.py`); an operator may override the whole document with JSON from env (never YAML).

Vocabulary:
- provider   – an endpoint with a data-handling posture (anthropic | openai | bedrock | azure | ollama).
- deployment – one model on one provider; becomes one LiteLLM Router model group (`model_name` = deployment id).
- model      – a logical model (e.g. `claude-sonnet`) = ordered deployments of the same model on several providers.
- tier       – Model Router policy: `msn-fast | msn-balanced | msn-frontier | …` → ordered logical models / refs.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

ProviderKind = Literal["anthropic", "openai", "bedrock", "azure", "ollama", "deepseek", "gemini", "mistral", "openrouter", "groq",
                       "xai"]
ModelMode = Literal["chat", "embedding"]
_ID = re.compile(r"^[a-z0-9][a-z0-9-]*$")


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class ProviderConfig(_Strict):
    id: str
    kind: ProviderKind
    api_base: str | None = None
    #: Name of the env var holding the API key (secrets never live in config). Bedrock uses the AWS chain, Ollama none.
    api_key_env: str | None = None
    api_version: str | None = None  # azure
    aws_region_name: str | None = None  # bedrock
    #: Data-residency region of the endpoint (`us`, `eu`, `us-east-1`, `local`).
    region: str | None = None
    #: Zero-data-retention contract (or data never leaves our network, e.g. local Ollama).
    zdr: bool = False
    #: Data-handling posture rank, higher = stricter. Failover never goes to a lower posture than the primary.
    posture: int | None = Field(default=None, ge=0, le=100)
    timeout_s: float = Field(default=600.0, gt=0)
    enabled: bool = True
    #: Extra LiteLLM params for every deployment of this provider (e.g. `extra_headers`).
    litellm_params: dict[str, Any] = Field(default_factory=dict)

    @field_validator("id")
    @classmethod
    def _id(cls, v: str) -> str:
        if not _ID.match(v):
            raise ValueError("provider id must match ^[a-z0-9][a-z0-9-]*$")
        return v

    @property
    def effective_posture(self) -> int:
        return self.posture if self.posture is not None else (50 if self.zdr else 10)

    @property
    def requires_key(self) -> bool:
        return self.kind not in ("bedrock", "ollama")


class Deployment(_Strict):
    provider: str
    #: Provider-native model id (Anthropic id, Bedrock model id, Azure deployment name, Ollama tag…).
    model: str = Field(min_length=1)
    #: OpenAI-style params this deployment rejects (e.g. sampling params on Claude Opus 5.5) – dropped before the call.
    drop_params: tuple[str, ...] = ()
    #: Extra LiteLLM params (tests use `mock_response`).
    litellm_params: dict[str, Any] = Field(default_factory=dict)

    @property
    def ref(self) -> str:
        return f"{self.provider}/{self.model}"


class ModelEntry(_Strict):
    deployments: tuple[Deployment, ...] = Field(min_length=1)
    mode: ModelMode = "chat"
    context_window: int | None = Field(default=None, gt=0)


class Price(_Strict):
    input_per_1m: float = Field(ge=0)
    output_per_1m: float = Field(default=0.0, ge=0)
    cached_input_per_1m: float | None = Field(default=None, ge=0)
    cache_write_per_1m: float | None = Field(default=None, ge=0)


class Budget(_Strict):
    usd: float | None = Field(default=None, gt=0)
    tokens: int | None = Field(default=None, gt=0)


class PromptLogPolicy(_Strict):
    """Opt-in prompt/completion log (`promptlog.py`, `llm.prompt_logs`). Off by default; never active for ZDR tenants.
    An admin setting stored in `llm.prompt_log_settings` (admin API) wins over this config default."""

    enabled: bool = False
    #: Fraction of eligible calls that are logged (deterministic per request id).
    sample_rate: float = Field(default=1.0, ge=0.0, le=1.0)
    #: Max characters stored for the prompt and (separately) for the completion; also capped by max_context_tokens × 4.
    max_chars: int = Field(default=32_000, ge=256, le=2_000_000)
    #: Rows expire (and are purged) this many days after the call.
    retention_days: int = Field(default=30, ge=1, le=365)


class TenantPolicy(_Strict):
    allowed_providers: tuple[str, ...] | None = None
    allowed_regions: tuple[str, ...] | None = None
    #: Regulated tenants: only ZDR providers.
    zdr_required: bool = False
    #: Tiers, logical model ids or `provider/model` refs. None = any configured model.
    allowed_models: tuple[str, ...] | None = None
    max_context_tokens: int = Field(default=200_000, gt=0)
    budget: Budget | None = None
    budget_period: Literal["day", "month"] = "month"
    #: Lifetime cap per task (all calls carrying the same task id).
    task_budget: Budget | None = None
    redact_secrets: bool = True
    redact_pii: bool = True
    #: LLM_RESPONSE phase: also redact secrets/PII in (non-streamed) model output.
    redact_response: bool = False
    #: Prompt/completion logging default for this tenant (opt-in; ignored when `zdr_required`).
    prompt_log: PromptLogPolicy = PromptLogPolicy()


class BreakerConfig(_Strict):
    transient_threshold: int = Field(default=3, gt=0)
    cooldown_ladder_s: tuple[float, ...] = Field(default=(60.0, 300.0, 1800.0), min_length=1)


class RouterConfig(_Strict):
    """LiteLLM Router knobs. Cross-provider failover is the MSN plan (ordered per-request fallbacks); LiteLLM's flat
    cooldown is disabled by default because the MSN breaker owns the 1/5/30 ladder (see README "deviations")."""

    num_retries: int = Field(default=0, ge=0)
    max_fallbacks: int = Field(default=10, gt=0)
    routing_strategy: Literal["simple-shuffle", "least-busy", "latency-based-routing", "usage-based-routing-v2"] = "simple-shuffle"
    litellm_cooldowns: bool = False
    timeout_s: float | None = None


class GatewayConfig(_Strict):
    providers: tuple[ProviderConfig, ...] = Field(min_length=1)
    models: dict[str, ModelEntry] = Field(default_factory=dict)
    tiers: dict[str, tuple[str, ...]] = Field(default_factory=dict)
    #: External model names → tier/logical/ref (glob patterns allowed), e.g. what Claude Code sends.
    model_aliases: dict[str, str] = Field(default_factory=dict)
    #: Keyed by deployment ref (`provider/model`) or logical id.
    prices: dict[str, Price] = Field(default_factory=dict)
    tenants: dict[str, TenantPolicy] = Field(default_factory=dict)
    default_tenant: TenantPolicy = TenantPolicy()
    allow_unknown_tenants: bool = False
    breaker: BreakerConfig = BreakerConfig()
    router: RouterConfig = RouterConfig()
    session_token_default_ttl_s: int = Field(default=900, gt=0, le=3600)
    max_body_bytes: int = Field(default=10 * 1024 * 1024, gt=0)
    emit_usage_events: bool = True

    @model_validator(mode="after")
    def _refs(self) -> GatewayConfig:
        ids: set[str] = set()
        for p in self.providers:
            if p.id in ids:
                raise ValueError(f"duplicate provider {p.id}")
            ids.add(p.id)
        refs: set[str] = set()
        for name, m in self.models.items():
            for d in m.deployments:
                if d.provider not in ids:
                    raise ValueError(f"model {name} references unknown provider {d.provider}")
                if d.ref in refs:
                    raise ValueError(f"deployment {d.ref} is declared by more than one model (a deployment belongs to one logical model)")
                refs.add(d.ref)
        for tier, items in self.tiers.items():
            for r in items:
                if r not in self.models and r not in refs:
                    raise ValueError(f"tier {tier} references unknown model {r}")
        for alias, target in self.model_aliases.items():
            if target not in self.tiers and target not in self.models and target not in refs:
                raise ValueError(f"model alias {alias} targets unknown {target}")
        return self

    def provider(self, pid: str) -> ProviderConfig:
        return next(p for p in self.providers if p.id == pid)


def parse_config(data: dict[str, Any]) -> GatewayConfig:
    return GatewayConfig.model_validate(data)


def load_config(config_json: str | None = None, config_file: str | None = None, tenants_json: str | None = None) -> GatewayConfig:
    """Env JSON (inline or a .json file) replaces the Python defaults; `tenants_json` overlays tenant policies."""
    from .defaults import default_config

    if config_json:
        cfg = parse_config(json.loads(config_json))
    elif config_file:
        path = Path(config_file)
        if path.suffix.lower() != ".json":
            raise ValueError("MSN_MODEL_GATEWAY_CONFIG_FILE must be a .json file (behaviour is code; no YAML)")
        cfg = parse_config(json.loads(path.read_text(encoding="utf-8")))
    else:
        cfg = default_config()
    if tenants_json:
        overlay = {k: TenantPolicy.model_validate(v) for k, v in json.loads(tenants_json).items()}
        cfg = cfg.model_copy(update={"tenants": {**cfg.tenants, **overlay}})
    return cfg
