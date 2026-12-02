"""Contract compiler hook: builders whose ownership paths include Infrastructure-as-Code are told what the review's
`iac_scan` (gate G4 from T3) blocks; other tasks' contracts are unchanged."""
from msn_ai.agents.harness import build_contract
from msn_ai.core.vocabulary import AgentRole, RiskTier, SideEffect
from msn_ai.product.models import AcceptanceCriterion, PlannedTask
from msn_ai.product.planning import tier_budget

ACS = [AcceptanceCriterion(ac_id="AC-1", statement="the service is deployed to staging", given="g", when="w", then="t",
                           verification_methods=["e2e"], min_proof_level="P2")]
KW = {"tenant_id": "t", "project_id": "p", "work_item_id": "wi", "tier": RiskTier.T3, "spec_id": "s", "spec_version": 1,
      "acceptance": ACS, "repo_ref": "r", "base_commit": "b", "upstream_contracts": {}, "principal": "u"}


def _task(role: AgentRole, paths: list[str]) -> PlannedTask:
    return PlannedTask(id="T-1", role=role, title="ship it", side_effect_class=SideEffect.SE2, acceptance_refs=["AC-1"],
                       ownership_paths=paths, budget=tier_budget(RiskTier.T3, role))


def test_iac_owning_builder_gets_the_iac_scan_hint() -> None:
    goal = build_contract(task=_task(AgentRole.DEVOPS, ["deploy/k8s/**", "infra/**"]), **KW).goal  # type: ignore[arg-type]
    assert "iac_scan" in goal and "0.0.0.0/0" in goal


def test_other_tasks_unchanged() -> None:
    assert "iac_scan" not in build_contract(task=_task(AgentRole.DEVELOPER, ["src/auth/**"]), **KW).goal  # type: ignore[arg-type]
    assert "iac_scan" not in build_contract(task=_task(AgentRole.ARCHITECT, ["infra/**"]), **KW).goal  # type: ignore[arg-type]
