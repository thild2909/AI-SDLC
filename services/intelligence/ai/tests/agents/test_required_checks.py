"""Required checks must be runnable by the task's role (no unsatisfiable check → no endless failure)."""
from msn_ai.agents.harness import required_checks
from msn_ai.agents.roles import ROLES
from msn_ai.core.vocabulary import AgentRole, RiskTier
from types import SimpleNamespace

from msn_ai.product.models import PlannedTask


def _task(role: AgentRole) -> PlannedTask:
    return SimpleNamespace(role=role)  # type: ignore[return-value]  # required_checks reads only .role


def test_read_only_role_without_check_capability_gets_no_required_check() -> None:
    caps = set(ROLES[AgentRole.ARCHITECT].effective_capabilities())
    assert not caps & {"test.run", "lint.run"}
    assert required_checks(_task(AgentRole.ARCHITECT), RiskTier.T1) == []


def test_read_only_role_that_can_run_checks_keeps_evidence_review() -> None:
    assert required_checks(_task(AgentRole.VERIFIER), RiskTier.T2) == ["evidence_review"]


def test_writer_checks_unchanged() -> None:
    assert required_checks(_task(AgentRole.DEVELOPER), RiskTier.T2) == ["lint", "typecheck", "unit_tests", "integration_tests"]
