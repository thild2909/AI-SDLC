"""Completion rejected for unrun required checks is attributed to the agent (repairable), not UNKNOWN."""
from msn.ai.v1 import ai_pb2
from msn.common.v1 import common_pb2
from google.protobuf import struct_pb2

from msn_ai.verification.grpc_service import failure_input_from_request
from msn_ai.verification.rules import run_rules
from msn_ai.verification.types import FailureClass


def _s(d: dict) -> struct_pb2.Struct:
    s = struct_pb2.Struct()
    s.update(d)
    return s


def test_guard_not_run_blockers_are_code_logic() -> None:
    req = ai_pb2.AttributionRequest(contract=common_pb2.TaskContract(task_id="t1"), attempt=1, check_results=[
        _s({"source": "guard", "kind": "not_run", "detail": "required check lint is not_run", "location": "lint"}),
        _s({"source": "guard", "kind": "not_run", "detail": "required check unit:AC-1 has no command in .msn/checks.json"}),
    ])
    fi, *_ = failure_input_from_request(req)
    out = run_rules(fi)
    assert out.candidates and out.candidates[0].cls == FailureClass.CODE_LOGIC
    assert "checks.json" in out.candidates[0].root_cause
