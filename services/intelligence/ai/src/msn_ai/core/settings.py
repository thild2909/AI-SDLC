"""Typed runtime configuration (Pydantic Settings). All config comes from env vars prefixed MSN_."""
from __future__ import annotations

from functools import lru_cache

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="MSN_", env_file=".env", extra="ignore")

    env: str = Field(default="local", description="local | test | staging | prod")
    database_url: str = "postgresql://msn:msn_dev_password@localhost:15432/msn"
    neo4j_uri: str = "bolt://localhost:7687"
    neo4j_user: str = "neo4j"
    neo4j_password: SecretStr = SecretStr("msn_dev_password")
    redis_url: str = "redis://:msn_dev_password@localhost:56379/0"
    nats_url: str = "nats://localhost:4222"

    # Model access ALWAYS goes through the MSN Model Gateway (LiteLLM-based), never directly to providers.
    model_gateway_url: str = "http://localhost:4000"
    model_gateway_token: SecretStr = SecretStr("dev-token")
    llm_mode: str = Field(default="gateway", description="gateway | fake (tests, offline dev)")
    llm_service_tenant: str = "msn-platform"  # tenant header for calls made outside a tenant request (DSPy)

    # gRPC endpoints of sibling services
    harness_addr: str = "localhost:50061"
    platform_addr: str = "localhost:50071"
    tool_gateway_addr: str = "localhost:50081"
    guard_addr: str = "localhost:50091"

    grpc_port: int = 50051
    http_port: int = 8090
    embedding_model: str = "text-embedding-3-small"
    embedding_dim: int = 256  # matches memory.memory_units.embedding vector(256)

    # Repo-level sources loaded at runtime. Empty = discover by walking up to the repo root (see core.repo).
    agents_dir: str = Field(default="", description="agents/ (role + skill Markdown, role JSON metadata)")
    data_dir: str = Field(default="", description="data/ (bench tasks, SE-Memory scenarios, memory profiles; JSON)")


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
