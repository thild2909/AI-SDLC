"""The 30 public seed benchmark tasks (BT-001..BT-030), 3 per category, loaded from `data/bench/tasks/*.json`.

Converted from the v2 bench (aeip/bench/tasks). Each file is validated against `data/schema/bench-task.schema.json`
(generated from `BenchmarkTask`) and the model's invariants. Held-out tasks are sealed and never stored here.
"""
from __future__ import annotations

from pathlib import Path

from ...core.data import load_records
from ..models import BenchmarkTask

SUBDIR = "bench/tasks"
SCHEMA = "bench-task"


def load_tasks(root: Path | None = None) -> tuple[BenchmarkTask, ...]:
    return load_records(SUBDIR, BenchmarkTask, SCHEMA, key=lambda t: t.id, root=root)


TASKS: tuple[BenchmarkTask, ...] = load_tasks()
