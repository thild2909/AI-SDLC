"""Verification intelligence: Failure Attribution Engine (docs/06 §6), recovery planner, repair-loop controller."""
from .engine import EngineDeps, FailureAttributionEngine
from .judge import CLOSED_QUESTIONS, LlmClosedQuestionJudge, aggregate_closed_answers
from .memory import FailureMemoryEntry, InMemoryFailureMemory
from .recovery import RECOVERY_STRATEGY, plan_recovery
from .repair_loop import NoAttributionError, RepairDecision, decide_repair
from .service import FailureAttributionService, HandledFailure
from .signature import error_signature, normalize_line, root_cause_key
from .store import AttributionStore, InMemoryAttributionStore, PgAttributionStore
from .types import (
    NO_CODE_REPAIR_CLASSES,
    TIER_REPAIR_LOOPS,
    AttributionRecord,
    FailureClass,
    FailureInput,
    RecoveryKind,
    RecoveryPlan,
)

__all__ = [
    "CLOSED_QUESTIONS", "NO_CODE_REPAIR_CLASSES", "RECOVERY_STRATEGY", "TIER_REPAIR_LOOPS", "AttributionRecord",
    "AttributionStore", "EngineDeps", "FailureAttributionEngine", "FailureAttributionService", "FailureClass",
    "FailureInput", "FailureMemoryEntry", "HandledFailure", "InMemoryAttributionStore", "InMemoryFailureMemory",
    "LlmClosedQuestionJudge", "NoAttributionError", "PgAttributionStore", "RecoveryKind", "RecoveryPlan",
    "RepairDecision", "aggregate_closed_answers", "decide_repair", "error_signature", "normalize_line",
    "plan_recovery", "root_cause_key",
]
