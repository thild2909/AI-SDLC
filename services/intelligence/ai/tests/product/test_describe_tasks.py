"""Every planned task carries a human description (what / why / done when); it never changes the plan hash."""
from __future__ import annotations

from msn_ai.core.vocabulary import RiskTier
from msn_ai.product.convert import plan_from_pb, plan_to_pb, question_to_pb
from msn_ai.product.describe import MAX_DESCRIPTION_CHARS, describe_tasks
from msn_ai.product.models import ClarifyQuestion
from msn_ai.product.planning import consensus, rule_plan
from msn_ai.product.spec import rule_draft

from .conftest import CLEAR_REQUEST


def _plan():
    spec = rule_draft(CLEAR_REQUEST, [], RiskTier.T2)
    return spec, consensus(rule_plan(spec, RiskTier.T2, "WI-1"), spec, RiskTier.T2, "WI-1")


def test_rule_plan_tasks_get_what_why_done() -> None:
    spec, plan = _plan()
    described = describe_tasks(plan, spec)
    for t in described.tasks:
        assert t.description and "Done when" in t.description, t.id
        if t.acceptance_refs:
            assert f"Why: it delivers {t.acceptance_refs[0]}" in t.description
            ac = next((a for a in spec.acceptance if a.ac_id == t.acceptance_refs[0]), None)
            if ac:
                assert ac.statement[:40] in t.description


def test_description_is_not_part_of_the_hash_and_survives_the_proto() -> None:
    spec, plan = _plan()
    described = describe_tasks(plan, spec)
    assert described.compute_hash() == plan.compute_hash()
    back = plan_from_pb(plan_to_pb(described))
    assert [t.description for t in back.tasks] == [t.description for t in described.tasks]
    assert back.plan_hash == plan.compute_hash()


def test_model_description_is_kept_and_clipped() -> None:
    spec, plan = _plan()
    t0 = plan.tasks[0].model_copy(update={"description": "Writes the API contract.  " + "x" * 3000})
    out = describe_tasks(plan.model_copy(update={"tasks": [t0, *plan.tasks[1:]]}), spec)
    assert out.tasks[0].description.startswith("Writes the API contract. ")
    assert len(out.tasks[0].description) <= MAX_DESCRIPTION_CHARS


def test_question_rationale_reaches_the_wire() -> None:
    q = ClarifyQuestion(question_id="Q-1", text="Who can reset a password?", options=["Users", "Admins"],
                        recommended="Users", dimension="users", rationale="Decides whether the reset needs an admin.")
    assert question_to_pb(q).rationale == "Decides whether the reset needs an admin."


def test_model_description_keeps_its_line_breaks() -> None:
    spec, plan = _plan()
    t0 = plan.tasks[0].model_copy(update={"description": "What: the contract.\n\n- Why:   AC-1\n- Done when: approved"})
    out = describe_tasks(plan.model_copy(update={"tasks": [t0, *plan.tasks[1:]]}), spec)
    assert out.tasks[0].description == "What: the contract.\n\n- Why: AC-1\n- Done when: approved"
