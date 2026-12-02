"""Typed runtime configuration (Pydantic Settings). All config comes from env vars prefixed MSN_."""
from __future__ import annotations

from functools import lru_cache

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="MSN_", env_file=".env", extra="ignore")

    env: str = Field(default="local", description="local | test | staging | prod")
    database_url: str = "postgresql://msn:msn_dev_password@localhost:15432/msn"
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
    rag_embedder: str = Field(default="", description="RAG embedder: hashing | gateway | '' (auto: MSN_EMBEDDING_MODE, "
                                                       "else hashing when llm_mode=fake, gateway otherwise)")

    # RAG reranking + evidence check (knowledge/rag/rerank.py)
    rag_rerank_mode: str = Field(default="rule", description="off | rule | model (model falls back to rule)")
    rag_rerank_model_tier: str = "fast"
    rag_rerank_max_candidates: int = 20  # candidates sent to the model reranker (rest keep the rule order)
    rag_rerank_batch: int = 10           # passages per model call
    rag_rerank_max_calls: int = 2        # hard cap on model calls per search (cost cap)
    rag_rerank_passage_chars: int = 1200  # passage truncation for the model reranker
    rag_relevance_threshold: float = 0.2  # hits below are dropped; none left ⇒ insufficient evidence
    rag_min_term_coverage: float = 0.5    # fraction of query terms/symbols the kept hits must cover

    # Groundedness / claim verification (verification/groundedness.py)
    groundedness_mode: str = Field(default="rule", description="rule | model (model falls back to rule)")
    groundedness_model_tier: str = "fast"
    groundedness_max_claims: int = 30     # claims judged by the model (rest: rule verdict)
    groundedness_min_score: float = 0.8   # grounded ⇔ supported/claims ≥ this
    judge_self_consistency_k: int = 1     # closed-question judge samples (majority vote, abstain on disagreement)

    # Decision Plane (decision/wiring.py): ONE plane per process, shared by product + agents
    decision_modes: str = Field(default="", description="per-point modes 'risk_tier=shadow,model_tier=active,…'; "
                                                        "unlisted points: shadow with a model, else off")
    decision_store: str = Field(default="", description="postgres | memory | '' (auto: postgres when the memory "
                                                        "store is Postgres)")
    decision_model_tier: str = "fast"     # closed-question judge tier at the Model Gateway
    decision_model_timeout_sec: float = 10.0

    # Safety (core/safety.py): Context Engine quarantine threshold for tool/RAG/graph/memory content (≤0 disables)
    injection_threshold: float = 0.5

    # Context compression (context/summarize.py): optional LLM summary of over-budget DATA items before truncation
    context_llm_summarize: bool = False
    context_summary_model_tier: str = "fast"  # cheap tier at the Model Gateway
    context_summary_max_calls: int = 3        # per assembly (cost cap); beyond it: truncation
    context_summary_min_tokens: int = 256     # smaller items are truncated without a model call

    # Memory maintenance (server_main.MemorySweeper): per-tenant MemoryManager.sweep() every N seconds (0 = disabled)
    memory_sweep_interval_sec: float = 3600.0
    # ... and, in the same sweep, learning effectiveness → dispute (shadow) learnings with negative uplift
    learning_flag_ineffective: bool = True
    learning_flag_min_injections: int = 5
    learning_flag_max_uplift: float = 0.0

    # Loop C proposal path (learning → Loop C): also run the DSPy optimisation hook (train split only) → candidate
    loop_c_dspy_optimize: bool = False
    # Loop C adoption overlays (prompt / skill / memory profile / router weights) cache TTL
    loop_c_overlay_ttl_sec: float = 30.0

    # Repo-level sources loaded at runtime. Empty = discover by walking up to the repo root (see core.repo).
    agents_dir: str = Field(default="", description="agents/ (role + skill Markdown, role JSON metadata)")
    data_dir: str = Field(default="", description="data/ (bench tasks, SE-Memory scenarios, memory profiles; JSON)")


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
