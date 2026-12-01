"""S9 Context Engine (docs/03 §11, docs/07 §10): profiles, slot budgets, fidelity ledger, trust framing with nonce
envelopes, progressive disclosure, cold digest, reproducible digest, delivery adaptation."""
from .budget import ContextBudgetError, ContextError, allocate
from .cold import digest_tool_results
from .disclosure import route_references, rules_for_paths
from .engine import ContextEngine, render_task
from .memory_adapter import ManagerMemoryRetriever
from .profiles import DEFAULT_PROFILES, DYNAMIC_SLOTS, SLOTS, STATIC_SLOTS, ContextProfile
from .render import render
from .sources import BuiltinContextSources, ContextSourceBundle, ContextSources
from .tokens import HeuristicEstimator, TokenEstimator, TokenizerEstimator, calibrate, default_estimator
from .trust import TRUST_PREAMBLE, frame, framing_for, neutralize
from .types import (
    AcceptanceItem,
    AssembleInput,
    CodeProvider,
    CodeSnippet,
    ContextItem,
    ContextPackage,
    ContextSlot,
    DirectoryRule,
    FidelityEntry,
    GraphFact,
    GraphProvider,
    InstructionDelivery,
    MemoryRecall,
    MemoryRetriever,
    RenderedPrompt,
    RetrievedMemoryItem,
    SkillEntry,
    SkillReference,
    SourceDoc,
    TaskSpec,
    ToolResultInput,
)

__all__ = [
    "DEFAULT_PROFILES", "DYNAMIC_SLOTS", "SLOTS", "STATIC_SLOTS", "TRUST_PREAMBLE", "AcceptanceItem", "AssembleInput",
    "BuiltinContextSources", "CodeProvider", "CodeSnippet", "ContextBudgetError", "ContextEngine", "ContextError",
    "ContextItem", "ContextPackage", "ContextProfile", "ContextSlot", "ContextSourceBundle", "ContextSources",
    "DirectoryRule", "FidelityEntry", "GraphFact", "GraphProvider", "HeuristicEstimator", "InstructionDelivery",
    "ManagerMemoryRetriever", "MemoryRecall", "MemoryRetriever", "RenderedPrompt", "RetrievedMemoryItem", "SkillEntry",
    "SkillReference", "SourceDoc", "TaskSpec", "TokenEstimator", "TokenizerEstimator", "ToolResultInput", "allocate",
    "calibrate", "default_estimator", "digest_tool_results", "frame", "framing_for", "neutralize", "render",
    "render_task", "route_references", "rules_for_paths",
]
