"""Agent organisation: the 8 teams of the hybrid multi-agent architecture (docs/modules/agent-organization.md).

Master Orchestrator (Temporal WorkItemLifecycle + LangGraph FeatureGraph) → Team Supervisors → Specialized Agents.
This module is the SINGLE SOURCE of the role → team map; the Go orchestrator (domain/teams.go), the platform
(src/common/teams.ts) and the console (lib/agents.ts) mirror it and their tests pin the same table.

A team supervisor is one role (`supervisor`) parameterised by its team: the planner names its task
`T-sup-<team>` (SUPERVISOR_PREFIX) and makes it depend on the team's member tasks; its output is team-review@1.
"""
from __future__ import annotations

from enum import StrEnum

from .vocabulary import AgentRole


class Team(StrEnum):
    PRODUCT = "product"; ARCHITECTURE = "architecture"; DESIGN = "design"; DEVELOPMENT = "development"
    QA = "qa"; SECURITY = "security"; DEVOPS = "devops"; KNOWLEDGE = "knowledge"


#: role → team (the orchestrator and the supervisor role itself belong to no team)
ROLE_TEAM: dict[AgentRole, Team] = {
    AgentRole.PRODUCT: Team.PRODUCT, AgentRole.BA: Team.PRODUCT, AgentRole.PLANNER: Team.PRODUCT,
    AgentRole.ESTIMATOR: Team.PRODUCT,
    AgentRole.ARCHITECT: Team.ARCHITECTURE, AgentRole.DATABASE: Team.ARCHITECTURE,
    AgentRole.DESIGNER: Team.DESIGN,
    AgentRole.DEVELOPER: Team.DEVELOPMENT, AgentRole.FRONTEND: Team.DEVELOPMENT, AgentRole.BACKEND: Team.DEVELOPMENT,
    AgentRole.AI_ENGINEER: Team.DEVELOPMENT, AgentRole.INTEGRATION: Team.DEVELOPMENT,
    AgentRole.QA: Team.QA, AgentRole.TEST_PLANNER: Team.QA, AgentRole.REVIEWER: Team.QA, AgentRole.VERIFIER: Team.QA,
    AgentRole.SECURITY: Team.SECURITY, AgentRole.COMPLIANCE: Team.SECURITY,
    AgentRole.DEVOPS: Team.DEVOPS, AgentRole.RELEASE: Team.DEVOPS, AgentRole.MONITORING: Team.DEVOPS,
    AgentRole.DOCS: Team.KNOWLEDGE,
}

#: roles a supervisor never reviews: the independent gates (code review, final verification) and release stay outside
#: the team loops so they judge the team's combined result
UNSUPERVISED_ROLES = frozenset({AgentRole.REVIEWER, AgentRole.VERIFIER, AgentRole.RELEASE, AgentRole.ORCHESTRATOR,
                                AgentRole.SUPERVISOR})

SUPERVISOR_PREFIX = "T-sup-"


def team_of(role: AgentRole) -> Team | None:
    return ROLE_TEAM.get(role)


def members(team: Team) -> list[AgentRole]:
    return [r for r, t in ROLE_TEAM.items() if t is team]


def supervisor_id(team: Team) -> str:
    return f"{SUPERVISOR_PREFIX}{team.value}"


def supervised_team(task_id: str) -> Team | None:
    """`T-sup-development` → Team.DEVELOPMENT; None for any other task id."""
    if not task_id.startswith(SUPERVISOR_PREFIX):
        return None
    try:
        return Team(task_id[len(SUPERVISOR_PREFIX):])
    except ValueError:
        return None
