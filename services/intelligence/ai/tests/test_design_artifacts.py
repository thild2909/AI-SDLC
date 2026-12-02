"""Contract-first for real: the reviewed design artifact (TaskOutcome.output_json of a design task) reaches every
dependent builder's contract — directly or transitively — not only the contract URI."""
from msn_ai.agents.graph import upstream_artifacts
from msn_ai.agents.harness import build_contract
from msn_ai.core.vocabulary import AgentRole, RiskTier
from msn_ai.product.models import PlannedTask, TaskBudget, WorkPlan

B = TaskBudget(tokens=1000, usd=1, wall_clock_sec=60, tool_calls=10, repair_loops=1)
PLAN = WorkPlan(risk_tier=RiskTier.T2, tasks=[
    PlannedTask(id="T-contract", role=AgentRole.ARCHITECT, title="Contract", output_contract="contract://wi1/interface", budget=B),
    PlannedTask(id="T-design", role=AgentRole.DESIGNER, title="UI design", depends_on=["T-contract"], output_contract="ui://wi1/spec", budget=B),
    PlannedTask(id="T-01-dev", role=AgentRole.DEVELOPER, title="Build", depends_on=["T-contract", "T-design"], ownership_paths=["src/**"], budget=B),
    PlannedTask(id="T-01-qa", role=AgentRole.QA, title="Test", depends_on=["T-01-dev"], ownership_paths=["tests/**"], budget=B),
])
BY_ID = {t.id: t for t in PLAN.tasks}
STATE = {"nodes": {"T-contract": {"output_json": '{"interface_contract": "POST /reset -> 202"}'},
                   "T-design": {"output_json": '{"screens": [{"id": "S1", "name": "Reset form"}]}'}, "T-01-dev": {}}}


def test_direct_and_transitive_artifacts() -> None:
    assert set(upstream_artifacts(STATE, BY_ID["T-01-dev"], BY_ID)) == {"T-contract", "T-design"}
    assert set(upstream_artifacts(STATE, BY_ID["T-01-qa"], BY_ID)) == {"T-contract", "T-design"}
    assert upstream_artifacts({"nodes": {}}, BY_ID["T-01-dev"], BY_ID) == {}


def test_builder_goal_carries_the_artifact() -> None:
    c = build_contract(tenant_id="t", project_id="p", work_item_id="wi1", task=BY_ID["T-01-dev"], tier=RiskTier.T2, spec_id="s",
                       spec_version=1, acceptance=[], repo_ref="", base_commit="", upstream_contracts={"T-contract": "contract://wi1/interface"},
                       principal="user:a", upstream_artifacts=upstream_artifacts(STATE, BY_ID["T-01-dev"], BY_ID))
    assert "POST /reset -> 202" in c.goal and "Reset form" in c.goal
    assert '<design-artifact task="T-design">' in c.goal
