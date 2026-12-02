"""Benchmark configurations (docs/02 G9): the three core arms baseline (H0), harness-enhanced, full — plus any number of
comparison arms (e.g. model comparison: `full` with per-role model pins).

Data: `data/bench/configs/<id>.json` (schema `data/schema/bench-config.schema.json`, generated from `BenchConfig`).
`models` pins, per agent role, the adapter (claude-code | codex | mock), the router tier (fast | balanced | frontier)
and/or a concrete model id. A runner that cannot enforce a pin refuses the configuration (never a silent mislabel).
"""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from ...core.data import load_records


CORE_CONFIGS = ("baseline", "harness-enhanced", "full")
Tier = Literal["fast", "balanced", "frontier"]


class ModelPin(BaseModel):
    """What executes one agent role in this arm (at least one field)."""

    model_config = ConfigDict(frozen=True, extra="forbid")
    adapter: str | None = Field(default=None, pattern=r"^[a-z][a-z0-9-]*$")
    tier: Tier | None = None
    model: str | None = Field(default=None, min_length=1, max_length=120)

    @model_validator(mode="after")
    def _some(self) -> ModelPin:
        if not (self.adapter or self.tier or self.model):
            raise ValueError("a model pin needs adapter, tier or model")
        return self

    def label(self) -> str:
        return self.model or "/".join(x for x in (self.adapter, self.tier) if x)


class BenchConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    id: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{1,62}$")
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
    #: agent role → model pin (empty = the model router decides; the core arms pin nothing)
    models: dict[str, ModelPin] = Field(default_factory=dict)

    def config_hash(self) -> str:
        # exclude_defaults keeps the hash of configurations without pins identical to the pre-pin schema
        return hashlib.sha256(self.model_dump_json(exclude_defaults=True).encode()).hexdigest()

    def pin(self, role: str = "developer") -> ModelPin | None:
        return self.models.get(role)

    def model_labels(self) -> dict[str, str]:
        return {r: p.label() for r, p in sorted(self.models.items())}


SUBDIR = "bench/configs"
SCHEMA = "bench-config"


def load_configs(root: Path | None = None) -> dict[str, BenchConfig]:
    """Core arms first (all three required), then the comparison arms by id."""
    recs: dict[str, BenchConfig] = {c.id: c for c in load_records(SUBDIR, BenchConfig, SCHEMA, key=lambda c: c.id, root=root)}
    missing = [k for k in CORE_CONFIGS if k not in recs]
    if missing:
        raise ValueError(f"data/{SUBDIR} must define the core configurations {CORE_CONFIGS}, missing {missing}")
    for k in CORE_CONFIGS:
        if recs[k].models:
            raise ValueError(f"core configuration {k} must not pin models (it is the router-decided reference arm)")
    return {**{k: recs[k] for k in CORE_CONFIGS}, **{k: recs[k] for k in sorted(recs) if k not in CORE_CONFIGS}}


CONFIGS: dict[str, BenchConfig] = load_configs()
BASELINE = CONFIGS["baseline"]
HARNESS_ENHANCED = CONFIGS["harness-enhanced"]
FULL = CONFIGS["full"]
