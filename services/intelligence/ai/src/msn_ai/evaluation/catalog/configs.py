"""The three benchmark configurations (docs/02 G9) as typed code: baseline (H0), harness-enhanced, full."""
from __future__ import annotations

import hashlib
from typing import Literal

from pydantic import BaseModel, ConfigDict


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


BASELINE = BenchConfig(
    id="baseline", description="Vanilla vendor harness (Claude Code / Codex CLI) in a plain container.",
    attestation_required=False, task_contract=False, policy_pep=False, completion_guard=False, breakers=(), guards=(),
    failure_attribution="off", repair_loop="vendor_default", independent_verifier=False, gates=(), memory_mode="off",
    checkpoints=False, context_engine=False, clarification=False, kg=False, decision_plane="off", model_router="fixed",
)

HARNESS_ENHANCED = BenchConfig(
    id="harness-enhanced", description="AEIP harness (contract, policy, sandbox, guards, verification, attribution); "
                                       "long-term memory off.",
    attestation_required=True, task_contract=True, policy_pep=True, completion_guard=True,
    breakers=("stall_fingerprint", "streak", "empty_turn", "loop_cap"),
    guards=("protected_paths", "config_protection", "completion_claim", "autonomy_git"), failure_attribution="v1",
    repair_loop="structured", independent_verifier=True, gates=("G1", "G2", "G3", "G4"), memory_mode="off",
    checkpoints=True, context_engine=True, clarification=True, kg=False, decision_plane="off",
    model_router="rule_based_v1",
)

FULL = HARNESS_ENHANCED.model_copy(update={
    "id": "full", "description": "Full system: harness + memory injection, Context Engine, KG and Decision Plane.",
    "failure_attribution": "v2", "memory_mode": "inject", "kg": True, "decision_plane": "active_where_promoted",
    "model_router": "v2_shadowed_by_v1",
})

CONFIGS: dict[str, BenchConfig] = {c.id: c for c in (BASELINE, HARNESS_ENHANCED, FULL)}
