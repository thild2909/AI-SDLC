"""The periodic memory sweep also runs the learning-effectiveness check (flag-ineffective → dispute / shadow)."""
from __future__ import annotations

from typing import Any

from lfx import auth_lesson, make_learning_fx, validate_and_approve, write_record

from msn_ai.memory import InMemoryMemoryStore, RetrieveQuery
from msn_ai.memory.maintenance import FlagPolicy, MemorySweeper, sweep_all

QUERY = "authorization check for the orders API endpoint"


def _runs(f: Any, n: int, inject_outcome: str, base_outcome: str) -> None:
    for k in range(n):
        r = f.m.retrieve(RetrieveQuery(actor=f.actor("backend"), task_contract_ref=f"TI{k}", profile_id="backend.learning",
                                       query=QUERY, token_budget=20_000))
        f.m.record_outcome(f.human(), r.retrieval_id, inject_outcome)
        r = f.m.retrieve(RetrieveQuery(actor=f.actor("backend"), task_contract_ref=f"TB{k}", profile_id="backend.learning",
                                       query=QUERY, token_budget=20_000, shadow_only=True))
        f.m.record_outcome(f.human(), r.retrieval_id, base_outcome)


def test_sweep_disputes_ineffective_learnings_per_tenant() -> None:
    f = make_learning_fx(InMemoryMemoryStore())
    bad = validate_and_approve(f, write_record(f, f.actor("backend"), auth_lesson()).memory_id)
    _runs(f, 5, "failure", "success")
    assert sweep_all(f.m).disputed == {}  # no policy → effectiveness not checked
    assert sweep_all(f.m, flag=FlagPolicy(enabled=False)).disputed == {}
    assert sweep_all(f.m, flag=FlagPolicy(min_injections=6)).disputed == {}  # not enough evidence yet
    run = sweep_all(f.m, flag=FlagPolicy(min_injections=5))
    assert run.disputed == {f.tenant: [bad.memory_id]}
    cur = f.m.get(f.human(), bad.memory_id)
    assert cur.injection_mode == "shadow" and "disputed" in cur.flags
    assert sweep_all(f.m, flag=FlagPolicy(min_injections=5)).disputed == {}  # idempotent
    assert MemorySweeper(f.m, 60, flag=FlagPolicy()).flag == FlagPolicy()


def test_flag_failure_is_isolated_per_tenant(monkeypatch: Any) -> None:
    f = make_learning_fx(InMemoryMemoryStore())
    validate_and_approve(f, write_record(f, f.actor("backend"), auth_lesson()).memory_id)
    import msn_ai.memory.maintenance as mnt

    def boom(*_: Any) -> list[str]:
        raise RuntimeError("view unavailable")

    monkeypatch.setattr(mnt, "_flag", boom)
    run = sweep_all(f.m, flag=FlagPolicy())
    assert f.tenant in run.swept and "flag-ineffective" in run.errors[f.tenant]
