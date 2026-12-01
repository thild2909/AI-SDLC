"""Shared core for the MSN intelligence service: settings, vocabulary, LLM access, DB access, gRPC server."""
from .llm import FakeLLM, GatewayLLM, LLMClient, LLMRequest, LLMResponse, Message, default_llm, dspy_lm, structured
from .settings import Settings, get_settings
from .vocabulary import AgentRole, Autonomy, DecidedBy, ProofLevel, RiskTier, SideEffect, Trust, at_least

__all__ = [
    "AgentRole", "Autonomy", "DecidedBy", "FakeLLM", "GatewayLLM", "LLMClient", "LLMRequest", "LLMResponse", "Message",
    "ProofLevel", "RiskTier", "Settings", "SideEffect", "Trust", "at_least", "default_llm", "dspy_lm", "get_settings", "structured",
]
