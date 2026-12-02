"""Specialist roles: database (T-data, data-model@1), frontend / backend builders, monitoring (registered only)."""
import json

import pytest
from pydantic import ValidationError

from msn_ai.agents.harness import breaking_migrations, build_contract
from msn_ai.agents.outputs import OUTPUT_SCHEMAS, DataModel
from msn_ai.agents.roles import load_role
from msn_ai.core.vocabulary import ROLE_TO_PB, AgentRole, RiskTier, SideEffect
from msn_ai.product.models import AcceptanceCriterion, PlannedTask, SpecDraft, TaskBudget, WorkPlan
from msn_ai.product.planning import (
    BUILDER_ROLES,
    DATA_ID,
    DESIGN_ID,
    MIGRATION_SAFETY_NOTE,
    builder_split,
    consensus,
    critique,
    rule_plan,
)


def ac(i: int, statement: str, methods: list[str] | None = None) -> AcceptanceCriterion:
    return AcceptanceCriterion(ac_id=f"AC-{i}", statement=statement, given="a user", when="they act", then="it works",
                               verification_methods=methods or ["unit_test", "integration_test"], min_proof_level="P2")


FULLSTACK = SpecDraft(goal="Customers can place orders", acceptance=[
    ac(1, "WHEN the customer submits the order form THE SYSTEM SHALL show a confirmation page", ["unit_test", "e2e"]),
    ac(2, "WHEN an order is submitted THE SYSTEM SHALL store it in the orders table"),
    ac(3, "WHEN GET /api/orders is requested THE SYSTEM SHALL return the orders with status 200"),
    ac(4, "WHEN the customer clicks the cancel button THE SYSTEM SHALL close the dialog", ["unit_test", "e2e"]),
])
B = TaskBudget(tokens=1000, usd=1, wall_clock_sec=60, tool_calls=10, repair_loops=1)


def _by_id(plan: WorkPlan) -> dict[str, PlannedTask]:
    return {t.id: t for t in plan.tasks}


def test_t2_plan_has_data_model_gate_after_the_contract() -> None:
    plan = consensus(rule_plan(FULLSTACK, RiskTier.T2, "wi1"), FULLSTACK, RiskTier.T2, "wi1")
    data = _by_id(plan)[DATA_ID]
    assert data.role is AgentRole.DATABASE and data.side_effect_class is SideEffect.SE0
    assert data.output_contract == "data://wi1/model" and data.acceptance_refs == ["AC-2"]
    assert data.depends_on == ["T-contract"]
    assert plan.consensus_agreed and MIGRATION_SAFETY_NOTE in plan.consensus_notes
    assert not critique(plan, [a.ac_id for a in FULLSTACK.acceptance], RiskTier.T2)


def test_data_task_at_any_tier_with_data_acs_and_none_without() -> None:
    for tier in (RiskTier.T0, RiskTier.T1):
        plan = rule_plan(FULLSTACK, tier, "wi1")
        data = next(t for t in plan.tasks if t.role is AgentRole.DATABASE)
        assert data.id == DATA_ID and data.acceptance_refs == ["AC-2"] and data.depends_on == ["T-contract"]
    ui_only = SpecDraft(goal="Close dialog", acceptance=[ac(1, "WHEN the user clicks the close button THE SYSTEM SHALL close the dialog", ["e2e"])])
    assert not any(t.role is AgentRole.DATABASE for t in rule_plan(ui_only, RiskTier.T2, "wi1").tasks)


def test_slices_split_into_frontend_and_backend_with_layer_gates() -> None:
    plan = consensus(rule_plan(FULLSTACK, RiskTier.T2, "wi1"), FULLSTACK, RiskTier.T2, "wi1")
    by_id = _by_id(plan)
    fe, be, fe2 = by_id["T-01-fe"], by_id["T-01-be"], by_id["T-02-fe"]
    assert fe.role is AgentRole.FRONTEND and fe.acceptance_refs == ["AC-1"]
    assert be.role is AgentRole.BACKEND and be.acceptance_refs == ["AC-2", "AC-3"]
    assert fe2.role is AgentRole.FRONTEND and fe2.acceptance_refs == ["AC-4"]
    # frontend waits for the UI spec (not the data model); backend for the contract + data model (not the UI spec)
    assert DESIGN_ID in plan.ancestors(fe.id) and DATA_ID not in plan.ancestors(fe.id)
    assert {"T-contract", DATA_ID} <= plan.ancestors(be.id) and DESIGN_ID not in plan.ancestors(be.id)
    # layer ownership: disjoint, so the two builders of one slice run in parallel; one backend owns the migrations
    assert not plan.ordered(fe.id, be.id)
    assert any(p.endswith("/ui/**") for p in fe.ownership_paths) and any(p.endswith("/server/**") for p in be.ownership_paths)
    assert "migrations/**" in be.ownership_paths and not any("migrations" in p for p in fe.ownership_paths)
    # docs waits for the development supervisor (instead of each builder), which reviews every implementation task;
    # the verifier still sees every implementation task
    assert by_id["T-docs"].depends_on == ["T-sup-development"]
    assert {"T-01-fe", "T-01-be", "T-02-fe"} <= set(by_id["T-sup-development"].depends_on)
    assert {"T-01-fe", "T-01-be", "T-02-fe"} <= plan.ancestors("T-verify")


def test_ambiguous_and_low_tier_groups_keep_the_developer() -> None:
    logic = [ac(1, "WHEN a total is rounded THE SYSTEM SHALL use half-even rounding")]
    ui_and_logic = [ac(1, "WHEN the user opens the page THE SYSTEM SHALL show the total", ["e2e"]),
                    ac(2, "WHEN a total is rounded THE SYSTEM SHALL use half-even rounding")]
    assert [r for r, _ in builder_split(logic, RiskTier.T2)] == [AgentRole.DEVELOPER]
    assert [r for r, _ in builder_split(ui_and_logic, RiskTier.T2)] == [AgentRole.DEVELOPER]
    assert [r for r, _ in builder_split(FULLSTACK.acceptance, RiskTier.T1)] == [AgentRole.DEVELOPER]
    plan = rule_plan(FULLSTACK, RiskTier.T1, "wi1")
    # below T2 the builder stays the generalist developer; the design deliverables are planned at every tier
    assert {t.role for t in plan.tasks if t.role in BUILDER_ROLES} == {AgentRole.DEVELOPER}
    assert {t.role for t in plan.tasks} <= {AgentRole.ARCHITECT, AgentRole.SECURITY, AgentRole.DATABASE,
                                            AgentRole.DESIGNER, AgentRole.TEST_PLANNER, AgentRole.DEVELOPER,
                                            AgentRole.VERIFIER}


def test_model_plan_is_normalised_with_specialists_and_data_model() -> None:
    model_plan = WorkPlan(risk_tier=RiskTier.T2, tasks=[
        PlannedTask(id="T-ui", role=AgentRole.DEVELOPER, title="Build the screens", acceptance_refs=["AC-1", "AC-4"],
                    ownership_paths=["web/**"], budget=B),
        PlannedTask(id="T-api", role=AgentRole.DEVELOPER, title="Build the API", acceptance_refs=["AC-2", "AC-3"],
                    ownership_paths=["api/**"], budget=B)])
    out = consensus(model_plan, FULLSTACK, RiskTier.T2, "wi1", planner_label="model planner")
    by_id = _by_id(out)
    assert by_id["T-ui"].role is AgentRole.FRONTEND and by_id["T-api"].role is AgentRole.BACKEND
    assert DATA_ID in by_id and DESIGN_ID in by_id
    assert DESIGN_ID in by_id["T-ui"].depends_on and DATA_ID not in by_id["T-ui"].depends_on
    assert DATA_ID in by_id["T-api"].depends_on and DESIGN_ID not in by_id["T-api"].depends_on
    assert out.consensus_agreed


def test_t3_model_plan_without_contract_gets_architect_contract_before_the_data_model() -> None:
    model_plan = WorkPlan(risk_tier=RiskTier.T3, tasks=[
        PlannedTask(id="T-1", role=AgentRole.DEVELOPER, title="Implement", acceptance_refs=["AC-1", "AC-2", "AC-3", "AC-4"],
                    ownership_paths=["src/**"], budget=B)])
    out = consensus(model_plan, FULLSTACK, RiskTier.T3, "wi1", planner_label="model planner")
    by_id = _by_id(out)
    assert by_id["T-contract"].role is AgentRole.ARCHITECT and "T-contract" in by_id[DATA_ID].depends_on
    assert {"T-contract", DATA_ID, DESIGN_ID} <= out.ancestors("T-1") and out.consensus_agreed


MODEL = {"entities": [{"name": "orders", "fields": [{"name": "id", "type": "uuid", "primary_key": True, "nullable": False}]}],
         "relations": [{"from_entity": "order_items", "to_entity": "orders", "cardinality": "1:n"}],
         "indexes": [{"entity": "orders", "fields": ["tenant_id", "created_at"], "reason": "list by tenant"}],
         "migrations": [{"id": "0041_add_orders", "description": "create orders", "backward_compatible": True},
                        {"id": "0042_drop_legacy", "description": "drop legacy_orders", "backward_compatible": False,
                         "rollback": ["re-create legacy_orders from 0041 backup", "redeploy previous release"]}]}


def test_data_model_schema() -> None:
    assert OUTPUT_SCHEMAS["data-model@1"] is DataModel
    dm = DataModel.model_validate(MODEL)
    assert [m.id for m in dm.breaking_migrations()] == ["0042_drop_legacy"]
    with pytest.raises(ValidationError):
        DataModel.model_validate({"entities": []})
    with pytest.raises(ValidationError):  # backward_compatible is required on every migration
        DataModel.model_validate({**MODEL, "migrations": [{"id": "x", "description": "y"}]})


def test_backend_contract_requires_rollback_of_breaking_migrations() -> None:
    arts = {DATA_ID: json.dumps(MODEL)}
    assert breaking_migrations(arts) == [(DATA_ID, "0042_drop_legacy", ["re-create legacy_orders from 0041 backup",
                                                                        "redeploy previous release"])]
    assert breaking_migrations({"T-design": '{"screens": []}', "x": "not json"}) == []
    kw = {"tenant_id": "t", "project_id": "p", "work_item_id": "wi1", "tier": RiskTier.T2, "spec_id": "s",
          "spec_version": 1, "acceptance": [], "repo_ref": "", "base_commit": "",
          "upstream_contracts": {DATA_ID: "data://wi1/model"}, "principal": "user:a", "upstream_artifacts": arts}
    be = PlannedTask(id="T-01-be", role=AgentRole.BACKEND, title="Build", ownership_paths=["src/**"], budget=B)
    fe = PlannedTask(id="T-01-fe", role=AgentRole.FRONTEND, title="Build", ownership_paths=["web/**"], budget=B)
    c = build_contract(task=be, **kw)
    assert "NOT backward compatible" in c.goal and "redeploy previous release" in c.goal
    assert c.role == ROLE_TO_PB[AgentRole.BACKEND] and "fs.write" in c.allowed_capabilities
    assert "NOT backward compatible" not in build_contract(task=fe, **kw).goal
    db = PlannedTask(id=DATA_ID, role=AgentRole.DATABASE, title="Model", output_contract="data://wi1/model", budget=B)
    assert "data model published as data://wi1/model" in build_contract(task=db, **{**kw, "upstream_artifacts": {}}).goal


def test_specialist_roles_load() -> None:
    db, fe, be, mon = (load_role(r) for r in ("database", "frontend", "backend", "monitoring"))
    assert db.output_schema == "data-model@1" and not db.can_write() and db.sandbox_profile == "readonly-analysis"
    assert "migration-safety" in db.skills and "erd-modeling" in db.skills
    assert fe.can_write() and be.can_write() and fe.side_effect_ceiling is SideEffect.SE1
    assert fe.output_schema == be.output_schema == "completion-claim@1"
    assert not mon.can_write() and mon.side_effect_ceiling is SideEffect.SE0
    assert {"log.read", "metric.read"} <= set(mon.effective_capabilities())
    assert {"incident-triage", "root-cause-analysis"} <= set(mon.skills) and mon.output_schema == "incident-analysis@1"
