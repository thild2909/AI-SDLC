"""Learning knowledge (docs/07 §8): structured lessons stored as `learning` memories.

- `record`        LearningKind / LearningRecord (content of a learning memory) + WriteInput rendering / parsing
- `promote`       project → organization (tenant) scope promotion with a project-identifier leakage check
- `proposer`      explicit LLM lesson proposer from a failure attribution (shadow candidates, human validation only)
- `loop_bridge`   approved learning → Loop C candidate changes (skill lessons, memory profile) + evaluation case
- `effectiveness` per-learning uplift (memory.learning_effectiveness) + disputing ineffective learnings
- `http`          `mount_learning(app, deps, auth)` — /v1/learning* admin endpoints

Rule-based learning capture lives in msn_ai.memory.extractors (success-pattern@1, tool-experience@1) and
msn_ai.memory.consolidation (success / failure pattern learnings).
"""
from .effectiveness import LearningEffect, MemoryEffect, compute_effectiveness, effectiveness, flag_ineffective
from .promote import LeakageError, LeakFinding, detect_leaks
from .record import (
    LearningKind,
    LearningRecord,
    ToolExperience,
    applies_to_role,
    from_memory,
    is_learning_content,
)

__all__ = ["LeakFinding", "LeakageError", "LearningEffect", "LearningKind", "LearningRecord", "MemoryEffect",
           "ToolExperience", "applies_to_role", "compute_effectiveness", "detect_leaks", "effectiveness",
           "flag_ineffective", "from_memory", "is_learning_content"]
