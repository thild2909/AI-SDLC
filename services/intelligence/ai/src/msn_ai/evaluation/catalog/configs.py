"""The three benchmark configurations (docs/02 G9): baseline (H0), harness-enhanced, full.

Data: `data/bench/configs/<id>.json` (schema `data/schema/bench-config.schema.json`, generated from `BenchConfig`).
"""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict

from ...core.data import load_records


class BenchConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    id: Literal["baseline", "harness-enhanced", "full"]
    description: str
    attestation_required: bool
    task_contract: bool
    policy_pep: bool
    completion_guard: bool
    breakers: tuple[str, ...]
    guards: tuple[str, ...]
    failure_attribution: Literal["off", "v1", "v2"]
    repair_loop: Literal["vendor_default", "structured"]
    independent_verifier: bool
    gates: tuple[str, ...]
    memory_mode: Literal["off", "inject"]
    checkpoints: bool
    context_engine: bool
    clarification: bool
    kg: bool
    decision_plane: Literal["off", "active_where_promoted"]
    model_router: str

    def config_hash(self) -> str:
        return hashlib.sha256(self.model_dump_json().encode()).hexdigest()


SUBDIR = "bench/configs"
SCHEMA = "bench-config"


def load_configs(root: Path | None = None) -> dict[str, BenchConfig]:
    order = ("baseline", "harness-enhanced", "full")
    recs: dict[str, BenchConfig] = {c.id: c for c in load_records(SUBDIR, BenchConfig, SCHEMA, key=lambda c: c.id, root=root)}
    if set(recs) != set(order):
        raise ValueError(f"data/{SUBDIR} must define exactly {order}, got {sorted(recs)}")
    return {k: recs[k] for k in order}


CONFIGS: dict[str, BenchConfig] = load_configs()
BASELINE = CONFIGS["baseline"]
HARNESS_ENHANCED = CONFIGS["harness-enhanced"]
FULL = CONFIGS["full"]
