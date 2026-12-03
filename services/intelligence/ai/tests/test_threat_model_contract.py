"""The design-stage threat model (T-threat, security) runs before any builder: there is no code to lint and no test
that proves an acceptance criterion yet. Its contract carries no check-running capability, so the harness adds no
lint / typecheck / unit:<AC> checks it could never pass; the post-implementation security review keeps them."""
from msn_ai.agents.harness import build_contract
from msn_ai.core.vocabulary import AgentRole, RiskTier
from msn_ai.product.models import AcceptanceCriterion, PlannedTask, TaskBudget

B = TaskBudget(tokens=1000, usd=1, wall_clock_sec=60, tool_calls=10, repair_loops=1)
AC = AcceptanceCriterion(ac_id="AC-1", statement="GET /health returns 200", given="the service runs", when="GET /health",
                         then="200", verification_methods=["unit_test", "integration_test"], min_proof_level="P2")


def _contract(task_id: str):
    task = PlannedTask(id=task_id, role=AgentRole.SECURITY, title="Threat model", acceptance_refs=["AC-1"], budget=B)
    return build_contract(tenant_id="t", project_id="p", work_item_id="wi1", task=task, tier=RiskTier.T1, spec_id="s",
                          spec_version=1, acceptance=[AC], repo_ref="", base_commit="", upstream_contracts={}, principal="user:a")


def _runs_checks(caps: list[str]) -> bool:
    return any(c in ("*", "shell.exec", "check.run") or c.startswith(("test.", "lint.")) for c in caps)


def test_threat_model_contract_cannot_run_checks() -> None:
    for tid in ("T-threat", "T-threat-2"):
        c = _contract(tid)
        assert not _runs_checks(list(c.allowed_capabilities)), c.allowed_capabilities
        assert "fs.read" in c.allowed_capabilities and list(c.required_checks) == []


def test_security_review_keeps_test_run() -> None:
    assert "test.run" in _contract("T-secreview").allowed_capabilities
