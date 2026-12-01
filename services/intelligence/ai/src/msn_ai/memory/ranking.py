"""Hybrid ranking (docs/07 §7.3): Score = wR·R + wT·T + wA·A + wP·P + wE·E.

Access policy is NOT a weight — it is a hard filter applied before ranking. Authority > similarity: an approved ADR
outranks a highly-similar untrusted note. Weights are per task type and calibrated by the SE-Memory benchmark.
"""
from __future__ import annotations

import math
from collections.abc import Sequence

from pydantic import BaseModel, ConfigDict, Field

from msn_ai.core.vocabulary import Trust

from .ids import days_between
from .types import LifecycleStatus, MemoryForm, ScoreComponents


class RankingWeights(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    relevance: float = Field(ge=0)
    temporal: float = Field(ge=0)
    authority: float = Field(ge=0)
    applicability: float = Field(ge=0)
    evidence: float = Field(ge=0)


DEFAULT_WEIGHTS = RankingWeights(relevance=0.4, temporal=0.15, authority=0.2, applicability=0.1, evidence=0.15)

#: Per task type defaults (to be calibrated by the SE-Memory benchmark, docs/07 §7.3).
TASK_TYPE_WEIGHTS: dict[str, RankingWeights] = {
    "default": DEFAULT_WEIGHTS,
    "bugfix": RankingWeights(relevance=0.45, temporal=0.1, authority=0.15, applicability=0.1, evidence=0.2),
    "feature": RankingWeights(relevance=0.35, temporal=0.1, authority=0.3, applicability=0.15, evidence=0.1),
    "migration": RankingWeights(relevance=0.35, temporal=0.25, authority=0.2, applicability=0.1, evidence=0.1),
    "review": RankingWeights(relevance=0.35, temporal=0.1, authority=0.3, applicability=0.15, evidence=0.1),
    "planning": RankingWeights(relevance=0.3, temporal=0.2, authority=0.2, applicability=0.1, evidence=0.2),
}

TRUST_AUTHORITY: dict[Trust, float] = {Trust.SYSTEM: 1.0, Trust.APPROVED: 0.9, Trust.INTERNAL: 0.6,
                                       Trust.UNTRUSTED: 0.15}
STATUS_AUTHORITY: dict[LifecycleStatus, float] = {
    LifecycleStatus.APPROVED: 1.0, LifecycleStatus.VALIDATED: 0.8, LifecycleStatus.OBSERVED: 0.5,
    LifecycleStatus.CANDIDATE: 0.35, LifecycleStatus.SUPERSEDED: 0.5, LifecycleStatus.RETIRED: 0.0,
    LifecycleStatus.REJECTED: 0.0,
}

#: Recency half-life per form (episodic experience ages faster than semantic facts).
HALF_LIFE_DAYS: dict[MemoryForm, float] = {MemoryForm.WORKING: 2, MemoryForm.SENSORY: 7, MemoryForm.EPISODIC: 90,
                                           MemoryForm.SEMANTIC: 365, MemoryForm.PROCEDURAL: 365}


def authority_score(trust: Trust, status: LifecycleStatus) -> float:
    """A combines source trust with lifecycle status (an approved ADR ≫ a candidate note)."""
    return 0.45 * TRUST_AUTHORITY[trust] + 0.55 * STATUS_AUTHORITY[status]


def temporal_score(valid_from: str, as_of: str, form: MemoryForm) -> float:
    """T: validity is already a hard filter; this is a recency score in [0.5, 1]."""
    age = max(0.0, days_between(valid_from, as_of))
    return 0.5 + 0.5 * math.pow(0.5, age / HALF_LIFE_DAYS[form])


def evidence_score(support_count: int, authority: float) -> float:
    """E: support saturates (1 − e^(−s/2)), scaled by authority."""
    sat = 1 - math.exp(-max(0, support_count) / 2)
    return sat * (0.5 + 0.5 * authority)


def applicability_score(memory_project_id: str | None, actor_project_id: str | None, memory_components: Sequence[str],
                        task_components: Sequence[str] | None = None) -> float:
    """P: project match (1) vs tenant-level (0.7), times component overlap when the task names components."""
    proj = 1.0 if memory_project_id and memory_project_id == actor_project_id else 0.7
    if not task_components:
        return proj
    task = {c.lower() for c in task_components}
    mem = [c.lower() for c in memory_components]
    overlap = 0.0 if not mem else sum(1 for c in mem if c in task) / min(len(task), len(mem))
    return proj * (0.5 + 0.5 * min(1.0, overlap))


def combine(w: RankingWeights, c: ScoreComponents) -> float:
    total = w.relevance + w.temporal + w.authority + w.applicability + w.evidence
    if total <= 0:
        return 0.0
    return (w.relevance * c.relevance + w.temporal * c.temporal + w.authority * c.authority
            + w.applicability * c.applicability + w.evidence * c.evidence) / total


def normalize_subject(s: str) -> str:
    """Normalised subject used for conflict detection and clustering."""
    return " ".join(s.strip().lower().split())
