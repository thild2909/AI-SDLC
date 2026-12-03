"""SDLC steps unlock in order: step 4 (UI/UX) waits for every step-3 task (contract, data model, threat model); step 5
(builders) waits for every design task. A design task completes only once the requester approved it (orchestrator)."""
from msn_ai.core.vocabulary import AgentRole, RiskTier
from msn_ai.product.models import AcceptanceCriterion, SpecDraft
from msn_ai.product.planning import BUILDER_ROLES, consensus, is_stage3_task, rule_plan


def ac(i: int, statement: str) -> AcceptanceCriterion:
    return AcceptanceCriterion(ac_id=f"AC-{i}", statement=statement, given="a user", when="they act", then="it works",
                               verification_methods=["unit_test", "integration_test", "e2e"], min_proof_level="P2")


SPEC = SpecDraft(goal="Assessors score a self-assessment and see the results dashboard", acceptance=[
    ac(1, "WHEN the assessor submits the assessment form THE SYSTEM SHALL store every answer in the database and show the score page"),
    ac(2, "WHEN an admin opens the dashboard screen THE SYSTEM SHALL list the stored assessments with their scores"),
    ac(3, "WHEN an unauthenticated user calls the API THE SYSTEM SHALL reject the request with 401")])


def test_ui_design_waits_for_every_step3_task_and_builders_for_every_design_task() -> None:
    for tier in (RiskTier.T1, RiskTier.T2, RiskTier.T3):
        plan = consensus(rule_plan(SPEC, tier, "wi1"), SPEC, tier, "wi1")
        stage3 = {t.id for t in plan.tasks if is_stage3_task(t)}
        designers = [t for t in plan.tasks if t.role is AgentRole.DESIGNER]
        assert stage3 and designers, (tier, [(t.id, t.role) for t in plan.tasks])
        for d in designers:
            assert stage3 <= plan.ancestors(d.id), (tier, d.id, d.depends_on)
        design = stage3 | {d.id for d in designers}
        for t in plan.tasks:
            if t.role in BUILDER_ROLES and t.role is not AgentRole.DOCS:
                assert design <= plan.ancestors(t.id), (tier, t.id)
