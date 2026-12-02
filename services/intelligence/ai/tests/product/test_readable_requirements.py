"""SDLC documents read as plain requirements prose: readable behaviours, no leaked ids, precise traceability, plain
discovery questions; strictly sequential design gates; re-planning guidance reaches builders and the plan hash."""
from __future__ import annotations

import pytest

from msn_ai.core.vocabulary import AgentRole, RiskTier
from msn_ai.product.describe import REVISION_LEAD, describe_tasks
from msn_ai.product.models import AcceptanceCriterion, Behaviour, SpecDraft
from msn_ai.product.planning import (
    BUILDER_ROLES,
    DATA_ID,
    DESIGN_ID,
    consensus,
    replan_guidance,
    rule_plan,
    without_replan_context,
)
from msn_ai.product.replay import rule_replay
from msn_ai.product.requirements import derive_requirements
from msn_ai.product.spec import ears_from, ears_normalize, normalize_draft, rule_draft
from msn_ai.product.text import strip_ref_prefix


def ac(i: int, statement: str, when: str = "w", then: str = "t", methods: list[str] | None = None) -> AcceptanceCriterion:
    return AcceptanceCriterion(ac_id=f"AC-{i}", statement=statement, given="g", when=when, then=then,
                               verification_methods=methods or ["unit_test"], min_proof_level="P1")  # type: ignore[arg-type]


@pytest.mark.parametrize(("raw", "clean"), [
    ("AC-19 (B19, R11): Destructive actions require confirmation", "Destructive actions require confirmation"),
    ("AC-01 (B01): Users can sign up", "Users can sign up"),
    ("R12: Passwords are hashed", "Passwords are hashed"),
    ("B3 - Orders are listed newest first", "Orders are listed newest first"),
    ("BR-1: Reduce support tickets", "Reduce support tickets"),
    ("NFR-2. Pages load within 2 seconds", "Pages load within 2 seconds"),
    ("B2B customers can export invoices", "B2B customers can export invoices"),
    ("Reports are emailed weekly", "Reports are emailed weekly"),
    ("AC-3:", "AC-3:"),  # nothing left after the id: keep the text rather than return ""
])
def test_strip_ref_prefix(raw: str, clean: str) -> None:
    assert strip_ref_prefix(raw) == clean


def test_behaviour_from_given_when_then_is_a_natural_sentence() -> None:
    raw = {"goal": "Sessions", "acceptance": [{
        "statement": "AC-4 (B04): A login creates a session", "given": "a registered user",
        "when": "They sign up and log in, then call GET /auth/me.",
        "then": "A server-side session exists, the response sets the session cookie",
        "verification_methods": ["unit_test"]}]}
    spec = normalize_draft(raw, RiskTier.T1)
    assert spec.acceptance[0].statement == "A login creates a session"
    ears = spec.behaviours[0].ears
    assert ears == ("When they sign up and log in, then call GET /auth/me, a server-side session exists, "
                    "the response sets the session cookie.")
    assert "WHEN" not in ears and "SHALL" not in ears
    assert ears_from("a reset is requested", "the system shall email a link") == \
        "When a reset is requested, the system shall email a link."
    assert ears_from("the token expired", "it is rejected") == "When the token expired, it is rejected."
    assert "ensure that" not in ears_from("x happens", "y is shown")


def test_model_behaviours_are_sentence_case_ears() -> None:
    assert ears_normalize("WHEN a user requests a reset THE SYSTEM SHALL email a reset link") == \
        "When a user requests a reset, the system shall email a reset link."
    assert ears_normalize("BHV-2: When an order ships, the system shall send an email.") == \
        "When an order ships, the system shall send an email."
    assert ears_normalize("THE SYSTEM SHALL log every login") == "The system shall log every login."
    assert ears_normalize({"trigger": "an order ships", "response": "send an email"}) == \
        "When an order ships, send an email."
    Behaviour(id="BHV-1", ears="When a user opens the page, the order list is shown.")  # readable form is valid EARS
    with pytest.raises(ValueError):
        Behaviour(id="BHV-1", ears="not ears")


def test_rule_draft_behaviours_are_readable_and_replay_still_scores() -> None:
    spec = rule_draft("Password reset.\n- AC-1: When a user requests a reset, the system emails a reset link\n"
                      "- When the link is older than 30 minutes, it is rejected", [], RiskTier.T1)
    assert spec.acceptance[0].statement.startswith("When a user requests a reset")
    assert all(not b.ears.startswith("WHEN") and "SHALL" not in b.ears for b in spec.behaviours)
    assert rule_replay(spec).behaviour_recall == 1.0 and rule_replay(spec).ac_recall == 1.0


def test_requirements_are_plain_and_precisely_traced() -> None:
    spec = SpecDraft(
        goal="Users manage their invoices without support",
        acceptance=[ac(1, "AC-1 (B01): An admin can export invoices as CSV", "an admin exports invoices",
                       "a CSV file with all invoices is downloaded"),
                    ac(2, "Deleting an invoice asks for confirmation", "a user deletes an invoice",
                       "a confirmation dialog is shown"),
                    ac(3, "AC-19 (B19, R11): Invoice data is encrypted at rest", "an invoice is stored",
                       "it is encrypted at rest"),
                    *(ac(i, f"Users can filter invoices by field {i}", f"a user filters by field {i}",
                         f"only matching invoices are listed for field {i}") for i in range(4, 25))],
        behaviours=[Behaviour(id="BHV-1", ears="When an admin exports invoices, a CSV file with all invoices is downloaded."),
                    Behaviour(id="BHV-2", ears="When a user deletes an invoice, a confirmation dialog is shown.")],
        constraints=["Success metric: support tickets about invoices drop by 30%", "R2: All endpoints use TLS security",
                     "REPLAN CONTEXT: stage 5 review round 1: requester asked for changes"])
    reqs = {r.id: r for r in derive_requirements(spec)}
    assert reqs["BR-1"].text == spec.goal and reqs["BR-1"].acceptance_refs == []
    assert reqs["BR-2"].text == "support tickets about invoices drop by 30%"
    assert reqs["FR-1"].acceptance_refs == ["AC-1"] and reqs["FR-2"].acceptance_refs == ["AC-2"]
    assert all(len(r.acceptance_refs) <= 3 for r in reqs.values())
    nfr = [r for r in reqs.values() if r.kind == "non_functional"]
    assert [r.text for r in nfr] == ["All endpoints use TLS security", "Invoice data is encrypted at rest"]
    texts = " ".join(r.text for r in reqs.values())
    assert "AC-" not in texts and "Success metric" not in texts and "REPLAN" not in texts
    # the functional "asks for confirmation" AC is not an NFR
    assert not any("confirmation" in r.text for r in nfr)


# ------------------------------------------------------------------ planning
FULLSTACK = SpecDraft(goal="Customers can place orders", acceptance=[
    ac(1, "When the customer submits the order form, a confirmation page is shown", methods=["unit_test", "e2e"]),
    ac(2, "When an order is submitted, it is stored in the orders table"),
    ac(3, "When GET /api/orders is requested, the orders are returned with status 200"),
    ac(4, "When a payment webhook from Stripe arrives, the order is marked paid")])


def test_design_and_data_model_gate_every_builder() -> None:
    plan = consensus(rule_plan(FULLSTACK, RiskTier.T2, "wi1"), FULLSTACK, RiskTier.T2, "wi1")
    builders = [t for t in plan.tasks if t.role in BUILDER_ROLES and t.role is not AgentRole.DOCS]
    assert {t.role for t in builders} >= {AgentRole.FRONTEND, AgentRole.BACKEND}
    for t in builders:
        assert {DESIGN_ID, DATA_ID} <= plan.ancestors(t.id), t.id
    # the test plan still gates QA only
    assert all("T-test-plan" not in t.depends_on for t in plan.tasks if t.role in (AgentRole.FRONTEND, AgentRole.BACKEND))


NOTE = ("REPLAN CONTEXT: stage 5 review round 1: requester asked for changes | "
        "human guidance (user:x): make the login button blue")


def test_replan_guidance_changes_the_hash_and_reaches_builders() -> None:
    replan = FULLSTACK.model_copy(update={"constraints": ["p95 latency within 300 ms", NOTE]})
    base = FULLSTACK.model_copy(update={"constraints": ["p95 latency within 300 ms"]})
    assert replan_guidance(replan) == "make the login button blue"
    assert without_replan_context(replan).constraints == ["p95 latency within 300 ms"]
    first = describe_tasks(consensus(rule_plan(base, RiskTier.T2, "wi1"), base, RiskTier.T2, "wi1"), base)
    again = describe_tasks(consensus(rule_plan(without_replan_context(replan), RiskTier.T2, "wi1"), replan,
                                     RiskTier.T2, "wi1"), replan)
    assert [t.id for t in first.tasks] == [t.id for t in again.tasks]  # same plan shape ...
    assert first.plan_hash != again.plan_hash  # ... but a new plan for the new guidance
    assert again.plan_hash == again.compute_hash()
    para = f"{REVISION_LEAD} make the login button blue"
    for t in again.tasks:
        if t.role in BUILDER_ROLES:
            assert t.description.endswith(para), t.id
        else:
            assert para not in t.description, t.id
    assert not any(REVISION_LEAD in t.description for t in first.tasks)
    assert describe_tasks(again, replan) == again  # idempotent
    # REPLAN CONTEXT is never a product constraint (no NFR, no performance scenario source)
    assert all("REPLAN" not in r.text for r in derive_requirements(replan))


def test_engine_rule_planner_seals_replan_guidance() -> None:
    from msn_ai.product import ProductIntelligence

    pi = ProductIntelligence()
    replan = FULLSTACK.model_copy(update={"constraints": [NOTE]})
    a = pi.plan_work(FULLSTACK, RiskTier.T2, "wi1")
    b = pi.plan_work(replan, RiskTier.T2, "wi1")
    assert a.plan_hash != b.plan_hash and b.revision_guidance == "make the login button blue"
    assert a.revision_guidance == ""
