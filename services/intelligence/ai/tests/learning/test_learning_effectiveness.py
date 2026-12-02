"""Learning effectiveness: injected runs vs. the role baseline (`memory.learning_effectiveness` on Postgres, computed
from the usage log elsewhere) and disputing ineffective learnings (→ shadow)."""
from __future__ import annotations

from typing import Any

from lfx import auth_lesson, make_learning_fx, validate_and_approve, write_record
from memfx import Fx

from msn_ai.learning.effectiveness import (
    compute_effectiveness,
    effectiveness,
    flag_ineffective,
    read_effectiveness_view,
)
from msn_ai.memory import RetrieveQuery

QUERY = "authorization check for the orders API endpoint"


def _runs(f: Fx, n_inject: int, inject_outcome: str, n_base: int, base_outcome: str) -> None:
    for k in range(n_inject):
        r = f.m.retrieve(RetrieveQuery(actor=f.actor("backend"), task_contract_ref=f"TI{k}", profile_id="backend.learning",
                                       query=QUERY, token_budget=20_000))
        f.m.record_outcome(f.human(), r.retrieval_id, inject_outcome)  # type: ignore[arg-type]
    for k in range(n_base):  # A/B control arm: nothing injected
        r = f.m.retrieve(RetrieveQuery(actor=f.actor("backend"), task_contract_ref=f"TB{k}", profile_id="backend.learning",
                                       query=QUERY, token_budget=20_000, shadow_only=True))
        f.m.record_outcome(f.human(), r.retrieval_id, base_outcome)  # type: ignore[arg-type]


def test_effectiveness_and_flag_ineffective(make_store: Any, store_kind: str) -> None:
    f = make_learning_fx(make_store())
    bad = validate_and_approve(f, write_record(f, f.actor("backend"), auth_lesson()).memory_id)
    assert bad.injection_mode == "inject"
    _runs(f, 5, "failure", 5, "success")

    computed = {(e.memory_id, e.role): e for e in compute_effectiveness(f.store, f.tenant)}
    e = computed[(bad.memory_id, "backend")]
    assert (e.injected_runs, e.injected_successes, e.success_rate_with, e.role_success_rate, e.uplift) == (
        5, 0, 0.0, 0.5, -0.5)
    view = read_effectiveness_view(f.store, f.tenant)
    if store_kind == "pg":  # the migration-0050 view agrees with the in-process computation
        assert view is not None
        assert {(v.memory_id, v.role): (v.injected_runs, v.injected_successes, v.success_rate_with,
                                        v.role_success_rate) for v in view} == \
            {k: (c.injected_runs, c.injected_successes, c.success_rate_with, c.role_success_rate)
             for k, c in computed.items()}
    else:
        assert view is None
    agg = {x.memory_id: x for x in effectiveness(f.store, f.tenant)}
    assert agg[bad.memory_id].uplift == -0.5 and agg[bad.memory_id].baseline == 0.5

    assert flag_ineffective(f.m, f.system(), min_injections=6) == []  # not enough evidence yet
    assert flag_ineffective(f.m, f.system(), min_injections=5) == [bad.memory_id]
    cur = f.m.get(f.human(), bad.memory_id)
    assert cur.injection_mode == "shadow" and "disputed" in cur.flags and cur.lifecycle_status == "approved"
    assert flag_ineffective(f.m, f.system(), min_injections=5) == []  # idempotent
    r = f.m.retrieve(RetrieveQuery(actor=f.actor("backend"), task_contract_ref="after", profile_id="backend.learning",
                                   query=QUERY, token_budget=20_000))
    assert bad.memory_id not in {i.memory_id for i in r.items}


def test_effective_learning_is_kept(fx: Fx) -> None:
    f = make_learning_fx(fx.store)
    good = validate_and_approve(f, write_record(f, f.actor("backend"), auth_lesson()).memory_id)
    _runs(f, 5, "success", 5, "failure")
    agg = {x.memory_id: x for x in effectiveness(f.store, f.tenant)}
    assert agg[good.memory_id].uplift == 0.5
    assert flag_ineffective(f.m, f.system(), min_injections=1) == []
