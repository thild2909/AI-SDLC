"""Product Intelligence (docs/03 §4): risk tier, ambiguity scoring, clarification, spec drafting, planning, replay.

gRPC: IntelligenceService (see service.py). `register(server, deps)` mounts it; deps may carry `settings`,
`decision_plane`, `dspy_lm` or a prebuilt `product_engine`.
"""
from __future__ import annotations

from typing import Any

from .engine import ProductIntelligence
from .models import (
    QA,
    AcceptanceCriterion,
    AmbiguityAssessment,
    Behaviour,
    ClarifyQuestion,
    ClarifyResult,
    Dimension,
    OpenQuestion,
    PlannedTask,
    ReplayResult,
    SpecDraft,
    TaskBudget,
    WorkPlan,
)


def register(server: Any, deps: Any) -> list[str]:
    from .service import register as _register

    return _register(server, deps)


__all__ = [
    "QA", "AcceptanceCriterion", "AmbiguityAssessment", "Behaviour", "ClarifyQuestion", "ClarifyResult", "Dimension",
    "OpenQuestion", "PlannedTask", "ProductIntelligence", "ReplayResult", "SpecDraft", "TaskBudget", "WorkPlan",
    "register",
]
