"""Planner rules for the team roles: ai_engineer / integration slices, test planner, compliance review and team
supervisors (docs/modules/agent-organization.md)."""
from __future__ import annotations

import pytest

from msn_ai.agents.outputs import OUTPUT_SCHEMAS, TeamReview
from msn_ai.agents.roles import NON_WRITING_ROLES, ROLES
from msn_ai.core.teams import ROLE_TEAM, UNSUPERVISED_ROLES, Team, supervised_team, supervisor_id
from msn_ai.core.vocabulary import ROLE_TO_PB, AgentRole, RiskTier, SideEffect, coerce_role
from msn_ai.product.models import AcceptanceCriterion, Requirement, SpecDraft
from msn_ai.product.planning import (
    COMPLIANCE_ID,
    READ_ONLY_ROLES,
    TEST_PLAN_ID,
    builder_split,
    consensus,
    critique,
    rule_plan,
    with_teams,
)


def ac(i: int, s: str, methods: list[str] | None = None) -> AcceptanceCriterion:
    return AcceptanceCriterion(ac_id=f"AC-{i}", statement=s, given="g", when="w", then="t",
                               verification_methods=methods or ["unit_test"], min_proof_level="P2")


def spec(*acs: AcceptanceCriterion, constraints: list[str] | None = None, reqs: list[Requirement] | None = None) -> SpecDraft:
    return SpecDraft(goal="Orders feature", acceptance=list(acs), constraints=constraints or [], requirements=reqs or [])


FULL = spec(ac(1, "The orders page shows a form with a submit button", ["e2e"]),
            ac(2, "POST /api/orders endpoint stores the order in the database", ["api_test"]),
            ac(3, "An LLM summarises the order through a RAG pipeline over the order history"),
            ac(4, "A Stripe payment gateway webhook confirms the payment"))


def plan(s: SpecDraft, tier: RiskTier):  # type: ignore[no-untyped-def]
    return consensus(rule_plan(s, tier, "WI-1"), s, tier, "WI-1")


def test_roles_registered_everywhere() -> None:
    new = [AgentRole.AI_ENGINEER, AgentRole.INTEGRATION, AgentRole.COMPLIANCE, AgentRole.TEST_PLANNER,
           AgentRole.ESTIMATOR, AgentRole.SUPERVISOR]
    assert [ROLE_TO_PB[r] for r in new] == [19, 20, 21, 22, 23, 24]
    for r in new:
        assert r in ROLES
    for r in (AgentRole.COMPLIANCE, AgentRole.TEST_PLANNER, AgentRole.ESTIMATOR, AgentRole.SUPERVISOR):
        assert r in NON_WRITING_ROLES and r in READ_ONLY_ROLES and ROLES[r].side_effect_ceiling is SideEffect.SE0
    for r in (AgentRole.AI_ENGINEER, AgentRole.INTEGRATION):
        assert ROLES[r].can_write() and ROLES[r].output_schema == "completion-claim@1"
    assert {ROLES[r].output_schema for r in new[2:]} == {"compliance-review@1", "test-plan@1", "estimate@1", "team-review@1"}
    assert {"api-spec@1", "test-plan@1", "compliance-review@1", "estimate@1", "team-review@1"} <= set(OUTPUT_SCHEMAS)
    assert coerce_role("LLM Engineer") is AgentRole.AI_ENGINEER and coerce_role("Integrations") is AgentRole.INTEGRATION
    assert coerce_role("Privacy officer") is AgentRole.COMPLIANCE and coerce_role("Test Planner") is AgentRole.TEST_PLANNER
    assert coerce_role("Team lead") is AgentRole.SUPERVISOR and coerce_role("ML engineer") is AgentRole.AI_ENGINEER


def test_team_registry_covers_every_role_once() -> None:
    assert set(ROLE_TEAM) == set(AgentRole) - {AgentRole.ORCHESTRATOR, AgentRole.SUPERVISOR}
    assert len(Team) == 8 and all(any(t is team for t in ROLE_TEAM.values()) for team in Team)
    assert ROLE_TEAM[AgentRole.FRONTEND] is Team.DEVELOPMENT and ROLE_TEAM[AgentRole.COMPLIANCE] is Team.SECURITY
    assert supervisor_id(Team.QA) == "T-sup-qa" and supervised_team("T-sup-qa") is Team.QA
    assert supervised_team("T-01-dev") is None and supervised_team("T-sup-nope") is None
    assert AgentRole.VERIFIER in UNSUPERVISED_ROLES and AgentRole.REVIEWER in UNSUPERVISED_ROLES


def test_ai_and_integration_slices_at_any_tier() -> None:
    split = builder_split(FULL.acceptance[2:], RiskTier.T0)
    assert [(r, [a.ac_id for a in p]) for r, p in split] == [(AgentRole.AI_ENGINEER, ["AC-3"]),
                                                              (AgentRole.INTEGRATION, ["AC-4"])]
    p = plan(FULL, RiskTier.T1)
    roles = {t.id: t.role for t in p.tasks}
    assert AgentRole.AI_ENGINEER in roles.values() and AgentRole.INTEGRATION in roles.values()
    assert not any(t.role is AgentRole.SUPERVISOR for t in p.tasks)  # T2+ only
    assert any(t.role is AgentRole.TEST_PLANNER for t in p.tasks)  # the test plan is planned at every tier
    integ = next(t for t in p.tasks if t.role is AgentRole.INTEGRATION)
    assert "T-contract" in integ.depends_on  # integration builds against the contract when there is one
    # a "data model" is the database's, never the AI engineer's
    assert [r for r, _ in builder_split([ac(1, "The data model stores orders in a table")], RiskTier.T2)] == [AgentRole.BACKEND]


def test_t2_test_plan_before_qa_and_supervisors() -> None:
    p = plan(FULL, RiskTier.T2)
    by = {t.id: t for t in p.tasks}
    assert not critique(p, [a.ac_id for a in FULL.acceptance], RiskTier.T2) and p.consensus_agreed
    tp = by[TEST_PLAN_ID]
    assert tp.role is AgentRole.TEST_PLANNER and tp.side_effect_class is SideEffect.SE0 and tp.output_contract
    for q in (t for t in p.tasks if t.role is AgentRole.QA):
        assert TEST_PLAN_ID in q.depends_on
    # the test plan is written against the ACTUAL API: it runs after the (supervised) backend builders
    assert "T-01-be" in p.ancestors(TEST_PLAN_ID) and "T-sup-development" in tp.depends_on
    dev = by["T-sup-development"]
    assert dev.role is AgentRole.SUPERVISOR and dev.side_effect_class is SideEffect.SE0
    members = {t.id for t in p.tasks if ROLE_TEAM.get(t.role) is Team.DEVELOPMENT}
    assert set(dev.depends_on) == members
    # downstream teams depend on the development supervisor instead of each builder
    for t in p.tasks:
        if t.id not in members and t.id != dev.id:
            assert not set(t.depends_on) & members, t.id
    assert "T-sup-qa" in by and set(by["T-sup-qa"].depends_on) == {TEST_PLAN_ID, *(t.id for t in p.tasks if t.role is AgentRole.QA)}
    assert "T-sup-qa" in by["T-review"].depends_on
    # design gates are human-reviewed: no architecture supervisor; stages are sequential, so the frontend waits for
    # the data model as well as the UI spec
    assert "T-sup-architecture" not in by and {"T-data", "T-design"} <= p.ancestors("T-01-fe")
    assert {"T-sup-development", "T-sup-qa"} <= p.ancestors("T-verify")


def test_development_supervisor_when_frontend_and_backend_split_even_alone() -> None:
    s = spec(ac(1, "The page shows the order total", ["e2e"]), ac(2, "The API returns the order total", ["api_test"]))
    p = plan(s, RiskTier.T2)
    sup = next(t for t in p.tasks if t.id == "T-sup-development")
    assert {p.task(d).role for d in sup.depends_on} == {AgentRole.FRONTEND, AgentRole.BACKEND}


def test_no_supervisor_for_a_single_member_team_or_low_tier() -> None:
    s = spec(ac(1, "The API returns the order total", ["api_test"]))
    p = plan(s, RiskTier.T2)
    assert not any(t.id == "T-sup-development" for t in p.tasks)  # one backend task
    assert not any(t.role is AgentRole.SUPERVISOR for t in plan(FULL, RiskTier.T1).tasks)


def test_compliance_review_when_acs_or_nfrs_touch_personal_data() -> None:
    s = spec(ac(1, "Users can export their personal data", ["api_test"]), ac(2, "The API returns the order total"))
    p = plan(s, RiskTier.T2)
    comp = next(t for t in p.tasks if t.id == COMPLIANCE_ID)
    assert comp.role is AgentRole.COMPLIANCE and comp.side_effect_class is SideEffect.SE0 and comp.acceptance_refs == ["AC-1"]
    assert {t.id for t in p.tasks if t.role is AgentRole.BACKEND} <= p.ancestors(COMPLIANCE_ID)
    assert COMPLIANCE_ID in p.ancestors("T-verify")
    nfr = spec(ac(1, "The API returns the order total", ["api_test"]),
               reqs=[Requirement(id="NFR-1", kind="non_functional", text="Audit every admin action")])
    assert any(t.id == COMPLIANCE_ID for t in plan(nfr, RiskTier.T2).tasks)
    assert not any(t.id == COMPLIANCE_ID for t in plan(spec(ac(1, "The API returns the total", ["api_test"])), RiskTier.T2).tasks)
    assert not any(t.id == COMPLIANCE_ID for t in plan(s, RiskTier.T1).tasks)


def test_t3_security_supervisor_reviews_security_and_compliance_not_the_threat_model() -> None:
    s = spec(ac(1, "Admins manage user permissions through the API", ["api_test"]),
             ac(2, "The page lists users", ["e2e"]))
    p = plan(s, RiskTier.T3)
    by = {t.id: t for t in p.tasks}
    assert set(by["T-sup-security"].depends_on) == {"T-secreview", COMPLIANCE_ID}
    assert "T-sup-security" not in p.ancestors("T-01-be")  # the threat model still gates the builders directly
    assert not critique(p, [a.ac_id for a in s.acceptance], RiskTier.T3) and p.consensus_agreed


def test_with_teams_is_idempotent_and_keeps_topological_order() -> None:
    p = rule_plan(FULL, RiskTier.T2, "WI-1")
    again = with_teams(p, FULL, RiskTier.T2, "WI-1")
    assert [t.id for t in again.tasks] == [t.id for t in p.tasks]
    assert [t.id for t in p.tasks] == p.topological_order()


@pytest.mark.parametrize("verdicts,expected", [({"T-1": "pass"}, {}), ({"T-1": "needs_fix"}, {"T-1": "fix it"})])
def test_team_review_needs_fix(verdicts: dict[str, str], expected: dict[str, str]) -> None:
    tr = TeamReview(team="development", members=[{"task_id": t, "verdict": v, "guidance": "fix it" if v == "needs_fix" else ""}
                                                 for t, v in verdicts.items()])
    assert tr.needs_fix() == expected


def test_verifier_never_waits_for_its_own_downstream_tasks() -> None:
    """A model plan with a task after the verifier (e.g. release) must stay acyclic once the verifier waits for sinks."""
    from msn_ai.product.models import PlannedTask, TaskBudget, WorkPlan
    from msn_ai.product.planning import verifier_waits

    b = TaskBudget(tokens=1000, usd=1.0, wall_clock_sec=60, tool_calls=10)
    plan = WorkPlan(risk_tier=RiskTier.T1, tasks=[
        PlannedTask(id="T-build", role=AgentRole.DEVELOPER, title="build it", budget=b),
        PlannedTask(id="T-tests", role=AgentRole.TEST_PLANNER, title="plan tests", budget=b),
        PlannedTask(id="T-verify", role=AgentRole.VERIFIER, title="verify it", depends_on=["T-build"], budget=b),
        PlannedTask(id="T-release", role=AgentRole.RELEASE, title="release it", depends_on=["T-verify"], budget=b),
    ])
    out = verifier_waits(plan)
    v = next(t for t in out.tasks if t.id == "T-verify")
    assert "T-tests" in v.depends_on and "T-release" not in v.depends_on
    assert len(out.topological_order()) == 4
