"""Default Model Router policy (Python, reviewed like code). Override with MSN_MODEL_GATEWAY_CONFIG_JSON / _FILE.

Postures (higher = stricter data handling):
  ollama-local 100 (never leaves the network) > bedrock 80 (in-account, ZDR) > anthropic 50 (ZDR contract)
  > azure-openai 40 (abuse-monitoring opt-out) > openai 10 (standard retention).
"""
from __future__ import annotations

from .config import (
    BreakerConfig,
    Deployment,
    GatewayConfig,
    ModelEntry,
    Price,
    ProviderConfig,
    TenantPolicy,
)

# Claude 5.5-generation models reject sampling params (temperature/top_p/top_k → 400).
_NO_SAMPLING = ("temperature", "top_p", "top_k")


def default_config() -> GatewayConfig:
    providers = (
        ProviderConfig(id="anthropic", kind="anthropic", api_key_env="ANTHROPIC_API_KEY", region="us", zdr=True, posture=50),
        ProviderConfig(id="bedrock-use1", kind="bedrock", aws_region_name="us-east-1", region="us-east-1", zdr=True, posture=80),
        ProviderConfig(id="azure-openai", kind="azure", api_key_env="AZURE_API_KEY", api_version="2024-10-21",
                       region="eastus", zdr=False, posture=40),
        ProviderConfig(id="openai", kind="openai", api_key_env="OPENAI_API_KEY", region="us", zdr=False, posture=10),
        ProviderConfig(id="ollama-local", kind="ollama", api_base="http://localhost:11434", region="local", zdr=True, posture=100),
    )
    models = {
        "claude-haiku": ModelEntry(context_window=1_000_000, deployments=(
            Deployment(provider="anthropic", model="claude-haiku-5-5", drop_params=_NO_SAMPLING),
            Deployment(provider="bedrock-use1", model="anthropic.claude-haiku-5-5", drop_params=_NO_SAMPLING),
        )),
        "claude-sonnet": ModelEntry(context_window=1_000_000, deployments=(
            Deployment(provider="anthropic", model="claude-sonnet-5-5", drop_params=_NO_SAMPLING),
            Deployment(provider="bedrock-use1", model="anthropic.claude-sonnet-5-5", drop_params=_NO_SAMPLING),
        )),
        "claude-opus": ModelEntry(context_window=1_000_000, deployments=(
            Deployment(provider="anthropic", model="claude-opus-5-5", drop_params=_NO_SAMPLING),
            Deployment(provider="bedrock-use1", model="anthropic.claude-opus-5-5", drop_params=_NO_SAMPLING),
        )),
        "gpt-4.1": ModelEntry(context_window=1_000_000, deployments=(
            Deployment(provider="azure-openai", model="gpt-4.1"),
            Deployment(provider="openai", model="gpt-4.1"),
        )),
        "gpt-4.1-mini": ModelEntry(context_window=1_000_000, deployments=(
            Deployment(provider="azure-openai", model="gpt-4.1-mini"),
            Deployment(provider="openai", model="gpt-4.1-mini"),
        )),
        "local-llama": ModelEntry(context_window=128_000, deployments=(Deployment(provider="ollama-local", model="llama3.1"),)),
        "text-embedding": ModelEntry(mode="embedding", deployments=(
            Deployment(provider="azure-openai", model="text-embedding-3-small"),
            Deployment(provider="openai", model="text-embedding-3-small"),
        )),
        "local-embedding": ModelEntry(mode="embedding", deployments=(Deployment(provider="ollama-local", model="nomic-embed-text"),)),
    }
    tiers = {
        "msn-fast": ("claude-haiku", "gpt-4.1-mini"),
        "msn-balanced": ("claude-sonnet", "gpt-4.1"),
        "msn-frontier": ("claude-opus", "claude-sonnet"),
        "msn-local": ("local-llama",),
        "msn-embed": ("text-embedding", "local-embedding"),
    }
    aliases = {
        "claude-*haiku*": "msn-fast",
        "claude-*sonnet*": "msn-balanced",
        "claude-*opus*": "msn-frontier",
        "claude-*fable*": "msn-frontier",
    }
    prices = {
        "claude-haiku": Price(input_per_1m=0.10, output_per_1m=0.50, cached_input_per_1m=0.01),
        "claude-sonnet": Price(input_per_1m=2.0, output_per_1m=10.0, cached_input_per_1m=0.10),
        "claude-opus": Price(input_per_1m=4.0, output_per_1m=20.0, cached_input_per_1m=0.20),
        "local-llama": Price(input_per_1m=0.0, output_per_1m=0.0),
        "local-embedding": Price(input_per_1m=0.0),
        # gpt-*/text-embedding: priced by LiteLLM's cost map.
    }
    return GatewayConfig(
        providers=providers,
        models=models,
        tiers=tiers,
        model_aliases=aliases,
        prices=prices,
        tenants={"t_dev": TenantPolicy()},
        default_tenant=TenantPolicy(),
        allow_unknown_tenants=False,
        breaker=BreakerConfig(),
    )
