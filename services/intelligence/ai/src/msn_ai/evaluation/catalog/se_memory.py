"""SE-Memory benchmark scenarios M01..M12 (docs/07 §11.2), loaded from `data/bench/se-memory/*.json`.

Each file is validated against `data/schema/se-memory-scenario.schema.json` (generated from `SeMemoryScenario`).
"""
from __future__ import annotations

from pathlib import Path

from ...core.data import load_records
from ..models import SeMemoryScenario

SUBDIR = "bench/se-memory"
SCHEMA = "se-memory-scenario"


def load_scenarios(root: Path | None = None) -> tuple[SeMemoryScenario, ...]:
    return load_records(SUBDIR, SeMemoryScenario, SCHEMA, key=lambda s: s.id, root=root)


SCENARIOS: tuple[SeMemoryScenario, ...] = load_scenarios()
