"""Operational settings from env (prefix MSN_). Routing/tenant behaviour lives in `config.py`/`defaults.py`."""
from __future__ import annotations

from functools import lru_cache

from pydantic import Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

LOCAL_DEV_SERVICE_TOKEN = "dev-token"  # matches services/intelligence/ai default MSN_MODEL_GATEWAY_TOKEN
LOCAL_DEV_TOKEN_KEY = "msn-local-dev-session-token-key-0123456789"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="MSN_", env_file=".env", extra="ignore")

    env: str = Field(default="local", description="local | test | staging | prod")
    model_gateway_host: str = "0.0.0.0"
    model_gateway_port: int = 4000

    #: Service bearer tokens, comma separated (`name:token` or bare token). Local default: `dev-token`.
    model_gateway_service_tokens: SecretStr | None = None
    #: HMAC keys for relay session tokens, comma separated; the first signs, all verify (rotation). ≥16 bytes each.
    model_gateway_token_keys: SecretStr | None = None

    model_gateway_config_json: str | None = None
    model_gateway_config_file: str | None = None
    model_gateway_tenants_json: str | None = None
    model_gateway_allow_unknown_tenants: bool | None = None

    redis_url: str | None = "redis://:msn_dev_password@localhost:56379/0"
    model_gateway_redis_enabled: bool = True
    nats_url: str | None = None
    model_gateway_events_url: str | None = None
    model_gateway_events_nats: bool = False
    guard_addr: str | None = None
    model_gateway_guard_timeout_s: float = 2.0
    #: Use httpx instead of aiohttp inside LiteLLM (needed for respx-based tests / corporate proxies).
    model_gateway_httpx_transport: bool = False
    log_level: str = "INFO"
    #: usage ledger (llm.usage) + routing overrides (llm.routing_overrides): `postgres` or `memory` (tests / no DB)
    model_gateway_persistence: str = Field(default="postgres", pattern="^(postgres|memory)$")
    database_url: str = "postgresql://msn:msn_dev_password@localhost:15432/msn"
    #: seconds an active routing override is cached per tenant (replicas converge within this window)
    model_gateway_override_ttl_s: float = 30.0
    #: seconds between prompt-log retention purges (expired rows of all tenants); 0 disables the loop
    model_gateway_prompt_log_purge_interval_s: float = Field(default=3600.0, ge=0)

    @field_validator("guard_addr", "nats_url", "redis_url", "model_gateway_events_url", mode="before")
    @classmethod
    def _blank_none(cls, v: object) -> object:
        return None if isinstance(v, str) and not v.strip() else v

    @property
    def is_local(self) -> bool:
        return self.env in ("local", "test", "dev")

    def service_tokens(self) -> dict[str, str]:
        """token → caller name."""
        raw = self.model_gateway_service_tokens.get_secret_value() if self.model_gateway_service_tokens else ""
        out: dict[str, str] = {}
        for i, item in enumerate(x.strip() for x in raw.split(",") if x.strip()):
            name, _, tok = item.partition(":") if ":" in item else (f"service-{i}", "", item)
            out[tok] = name
        if not out and self.is_local:
            out[LOCAL_DEV_SERVICE_TOKEN] = "local-dev"
        return out

    def token_keys(self) -> list[bytes]:
        raw = self.model_gateway_token_keys.get_secret_value() if self.model_gateway_token_keys else ""
        keys = [k.strip().encode() for k in raw.split(",") if k.strip()]
        if not keys and self.is_local:
            keys = [LOCAL_DEV_TOKEN_KEY.encode()]
        if not keys:
            raise ValueError("MSN_MODEL_GATEWAY_TOKEN_KEYS is required outside local/test")
        if any(len(k) < 16 for k in keys):
            raise ValueError("session token keys must be at least 16 bytes")
        return keys


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
