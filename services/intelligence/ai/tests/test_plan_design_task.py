"""UI/UX design task (SDLC stage 4): T2+ plans with UI acceptance criteria get a designer task before every builder."""
from msn_ai.agents.roles import load_role
from msn_ai.core.vocabulary import AgentRole, RiskTier, coerce_role
from msn_ai.product.models import AcceptanceCriterion, PlannedTask, SpecDraft, TaskBudget, WorkPlan
from msn_ai.product.planning import BUILDER_ROLES, DESIGN_ID, consensus, needs_contract_first, rule_plan


def ac(i: int, statement: str, methods: list[str] | None = None) -> AcceptanceCriterion:
    return AcceptanceCriterion(ac_id=f"AC-{i}", statement=statement, given="a user", when="they act", then="it works",
                               verification_methods=methods or ["unit_test", "integration_test"], min_proof_level="P2")


UI_SPEC = SpecDraft(goal="Users can reset their password", acceptance=[
    ac(1, "WHEN the user submits the reset form THE SYSTEM SHALL show a confirmation", ["unit_test", "e2e"]),
    ac(2, "WHEN the token is expired THE SYSTEM SHALL reject it")])


def test_rule_plan_has_design_gate_at_t2() -> None:
    plan = rule_plan(UI_SPEC, RiskTier.T2, "wi1")
    design = next(t for t in plan.tasks if t.id == DESIGN_ID)
    assert design.role is AgentRole.DESIGNER and design.acceptance_refs == ["AC-1"]
    assert design.output_contract == "ui://wi1/spec"
    by_id = {t.id: t for t in plan.tasks}

    def reaches(tid: str) -> bool:  # direct or transitive dependency on the design gate
        return DESIGN_ID in by_id[tid].depends_on or any(reaches(d) for d in by_id[tid].depends_on)

    for t in plan.tasks:
        if t.role in BUILDER_ROLES:
            assert reaches(t.id), t.id


def test_design_task_at_any_tier_with_ui_and_none_without_ui() -> None:
    for tier in (RiskTier.T0, RiskTier.T1):
        plan = rule_plan(UI_SPEC, tier, "wi1")
        design = next(t for t in plan.tasks if t.role is AgentRole.DESIGNER)
        assert design.id == DESIGN_ID and design.depends_on == ["T-contract"]
        assert all(DESIGN_ID in plan.ancestors(t.id) for t in plan.tasks if t.role in BUILDER_ROLES)
    backend = SpecDraft(goal="Expire reset tokens", acceptance=[ac(1, "WHEN the token is older than 30 minutes THE SYSTEM SHALL reject it")])
    assert not any(t.role is AgentRole.DESIGNER for t in rule_plan(backend, RiskTier.T2, "wi1").tasks)


def test_model_plan_gets_design_task_in_consensus() -> None:
    b = TaskBudget(tokens=1000, usd=1, wall_clock_sec=60, tool_calls=10, repair_loops=1)
    model_plan = WorkPlan(risk_tier=RiskTier.T2, tasks=[
        PlannedTask(id="T-1", role=AgentRole.DEVELOPER, title="Implement", acceptance_refs=["AC-1", "AC-2"], ownership_paths=["src/**"], budget=b)])
    out = consensus(model_plan, UI_SPEC, RiskTier.T2, "wi1", planner_label="model planner")
    ids = [t.id for t in out.tasks]
    assert DESIGN_ID in ids
    assert DESIGN_ID in next(t for t in out.tasks if t.id == "T-1").depends_on


def test_t2_data_change_is_contract_first_and_designer_role_loads() -> None:
    data = SpecDraft(goal="Persist reset tokens", acceptance=[ac(1, "WHEN a reset is requested THE SYSTEM SHALL store the token in the database")])
    assert needs_contract_first(data, RiskTier.T2, 1)
    assert coerce_role("UX designer") is AgentRole.DESIGNER or coerce_role("designer") is AgentRole.DESIGNER
    r = load_role("designer")
    assert r.output_schema == "ui-spec@1"
