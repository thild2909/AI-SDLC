"""HarnessTaskRunner sends the developer model pin (StartTaskRequest.model_pin) and the memory arm (memory_mode)."""
from __future__ import annotations

from typing import Any

from msn.harness.v1 import harness_pb2

from msn_ai.evaluation import TASKS
from msn_ai.evaluation.catalog.configs import CONFIGS, FULL
from msn_ai.evaluation.harness_runner import HarnessTaskRunner
from msn_ai.evaluation.runner import TrialSpec

T = {t.id: t for t in TASKS}


class Stub:
    def __init__(self) -> None:
        self.started: list[harness_pb2.StartTaskRequest] = []

    def StartTask(self, req: harness_pb2.StartTaskRequest) -> harness_pb2.TaskSession:
        self.started.append(req)
        return harness_pb2.TaskSession(session_id="s1", task_id=req.contract.task_id)

    def AwaitOutcome(self, ref: Any, timeout: float = 0) -> harness_pb2.TaskOutcome:
        return harness_pb2.TaskOutcome(session_id=ref.session_id, outcome=harness_pb2.OUTCOME_ESCALATED, reason="x")


def _run(config: Any) -> harness_pb2.StartTaskRequest:
    stub = Stub()
    HarnessTaskRunner(stub=stub).run_trial(TrialSpec(T["BT-001"], "h", config, config.config_hash(), 0, 1, "run"))
    return stub.started[0]


def test_tier_pin_and_memory_mode_are_sent() -> None:
    req = _run(CONFIGS["tier-fast"])
    assert req.HasField("model_pin") and req.model_pin.tier == "fast"
    assert req.memory_mode == (harness_pb2.MEMORY_MODE_ON if CONFIGS["tier-fast"].memory_mode == "inject"
                               else harness_pb2.MEMORY_MODE_OFF)


def test_memory_off_arm_and_no_pin() -> None:
    off = FULL.model_copy(update={"memory_mode": "off"})
    req = _run(off)
    assert req.memory_mode == harness_pb2.MEMORY_MODE_OFF
    if not any((p.tier or p.model) for p in FULL.models.values()):
        assert not req.HasField("model_pin")
