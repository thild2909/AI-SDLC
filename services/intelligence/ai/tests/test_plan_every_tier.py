"""SDLC deliverables at every tier: architecture contract, threat model and test plan for every work item; UI design
and data model whenever the spec has UI / data acceptance criteria (rule plans and model plans alike)."""
from msn_ai.core.vocabulary import AgentRole, RiskTier
from msn_ai.product.models import AcceptanceCriterion, PlannedTask, SpecDraft, TaskBudget, WorkPlan
from msn_ai.product.planning import (
    BUILDER_ROLES,
    DATA_ID,
    DESIGN_ID,
    TEST_PLAN_ID,
    consensus,
    critique,
    rule_plan,
    tier_budget,
)


def ac(i: int, statement: str, methods: list[str] | None = None) -> AcceptanceCriterion:
    return AcceptanceCriterion(ac_id=f"AC-{i}", statement=statement, given="a user", when="they act", then="it works",
                               verification_methods=methods or ["unit_test"], min_proof_level="P1")


FULL = SpecDraft(goal="Order list", acceptance=[
    ac(1, "WHEN the user opens the orders page THE SYSTEM SHALL show the order list", ["e2e"]),
    ac(2, "WHEN an order is placed THE SYSTEM SHALL store it in the orders table"),
])
LOGIC = SpecDraft(goal="Rounding", acceptance=[ac(1, "WHEN a total is rounded THE SYSTEM SHALL use half-even rounding")])


def test_every_tier_plans_contract_threat_model_and_test_plan() -> None:
    for tier in RiskTier:
        plan = consensus(rule_plan(FULL, tier, "wi1"), FULL, tier, "wi1")
        by_id = {t.id: t for t in plan.tasks}
        assert by_id["T-contract"].role is AgentRole.ARCHITECT and by_id["T-contract"].output_contract, tier
        assert by_id["T-threat"].role is AgentRole.SECURITY and by_id["T-threat"].depends_on == ["T-contract"], tier
        assert by_id[TEST_PLAN_ID].role is AgentRole.TEST_PLANNER, tier
        assert by_id[DESIGN_ID].role is AgentRole.DESIGNER and by_id[DATA_ID].role is AgentRole.DATABASE, tier
        for t in plan.tasks:
            if t.role in BUILDER_ROLES:
                assert {"T-contract", "T-threat"} <= plan.ancestors(t.id), (tier, t.id)
            assert t.budget == tier_budget(tier, t.role) or t.role in BUILDER_ROLES, (tier, t.id)
        assert {TEST_PLAN_ID, "T-threat"} <= plan.ancestors("T-verify")
        assert not critique(plan, ["AC-1", "AC-2"], tier), tier


def test_no_ui_or_data_task_without_matching_acs_at_low_tiers() -> None:
    plan = consensus(rule_plan(LOGIC, RiskTier.T0, "wi1"), LOGIC, RiskTier.T0, "wi1")
    roles = [t.role for t in plan.tasks]
    assert AgentRole.DESIGNER not in roles and AgentRole.DATABASE not in roles
    assert roles == [AgentRole.ARCHITECT, AgentRole.SECURITY, AgentRole.DEVELOPER, AgentRole.TEST_PLANNER,
                     AgentRole.VERIFIER]


def test_model_plan_gets_contract_and_threat_model_at_t0() -> None:
    b = TaskBudget(tokens=1000, usd=1, wall_clock_sec=60, tool_calls=10, repair_loops=1)
    model_plan = WorkPlan(risk_tier=RiskTier.T0, tasks=[
        PlannedTask(id="T-impl", role=AgentRole.DEVELOPER, title="Implement", acceptance_refs=["AC-1"],
                    ownership_paths=["src/**"], budget=b)])
    out = consensus(model_plan, LOGIC, RiskTier.T0, "wi1", planner_label="model planner")
    by_id = {t.id: t for t in out.tasks}
    assert by_id["T-contract"].output_contract == "contract://wi1/interface"
    assert by_id["T-threat"].depends_on == ["T-contract"]
    assert {"T-contract", "T-threat"} <= set(by_id["T-impl"].depends_on)
    assert TEST_PLAN_ID in by_id and {TEST_PLAN_ID, "T-impl"} <= out.ancestors("T-verify")
    assert out.consensus_agreed
