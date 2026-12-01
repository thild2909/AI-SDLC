"""contract_hash must equal the harness' internal/contract.HashOf (Go), or the harness refuses the contract
(BAD_INPUT "contract_hash does not match contract content"). Golden value computed by the Go implementation."""
from __future__ import annotations

from google.protobuf import struct_pb2
from msn.common.v1 import common_pb2 as cpb

from msn_ai.agents.harness import canonical_json, contract_hash


def _contract() -> cpb.TaskContract:
    c = cpb.TaskContract(task_id="T-1", work_item_id="wi", goal='Fix "x" \\ path\nline2\ttab\x01   <b>&é',
                         required_checks=["lint", "unit:AC-1"])
    c.budget.usd = 2.0
    c.budget.tokens = 120000
    c.budget.wall_clock_sec = 1800
    s = struct_pb2.Struct()
    s.update({"max_duplication_pct": 3.0, "ratio": 0.15, "tiny": 1e-7, "flag": True})
    c.entropy_thresholds.CopyFrom(s)
    return c


def test_contract_hash_matches_go_harness() -> None:
    assert contract_hash(_contract()) == "34f94a75ab77693788f106b038b5b85cd07a53737c61b54f96597fa8b8b383e2"


def test_contract_hash_ignores_existing_hash_and_changes_with_content() -> None:
    c = _contract()
    h = contract_hash(c)
    c.contract_hash = "stale"
    assert contract_hash(c) == h
    c.goal += "!"
    assert contract_hash(c) != h


def test_canonical_json_go_compatible() -> None:
    assert canonical_json({"b": [1, 2.0, 0.1, 1e-7], "a": None, "c": True}) == '{"a":null,"b":[1,2,0.1,0.0000001],"c":true}'
    assert canonical_json("<&> \x08") == '"<&>\\u2028\\u0008"'
