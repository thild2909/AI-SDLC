"""Typed requirements (BR/FR/NFR) and contradiction detection — SDLC stage 1."""
from msn_ai.core.vocabulary import RiskTier
from msn_ai.product.convert import spec_from_pb, spec_to_pb
from msn_ai.product.models import AcceptanceCriterion, Behaviour, SpecDraft
from msn_ai.product.requirements import apply_requirements, contradictions, derive_requirements


def ac(i: int, s: str) -> AcceptanceCriterion:
    return AcceptanceCriterion(ac_id=f"AC-{i}", statement=s, given="g", when="w", then="t", verification_methods=["unit_test"], min_proof_level="P1")


SPEC = SpecDraft(goal="Users can reset their password without support", acceptance=[
    ac(1, "WHEN a user requests a reset THE SYSTEM SHALL email a reset link"),
    ac(2, "WHEN the reset link is older than 30 minutes THE SYSTEM SHALL reject the reset link")],
    rules=["A reset link expires after 60 minutes"], constraints=["p95 latency of the reset endpoint within 300 ms"])


def test_typed_requirements() -> None:
    reqs = derive_requirements(SPEC)
    kinds = [r.id for r in reqs]
    assert kinds[0] == "BR-1" and "FR-1" in kinds and "FR-2" in kinds and "NFR-1" in kinds
    assert next(r for r in reqs if r.id == "FR-2").acceptance_refs == ["AC-2"]
    assert derive_requirements(SPEC.model_copy(update={"requirements": reqs})) == reqs  # idempotent


def test_contradictions_become_blocking_questions_from_t2() -> None:
    c = contradictions(SPEC)
    assert len(c) == 1 and "30 vs 60 min" in c[0]
    t2 = apply_requirements(SPEC, RiskTier.T2)
    q = [x for x in t2.open_questions if x.text.startswith("Contradiction")]
    assert len(q) == 1 and q[0].blocking
    assert not [x for x in apply_requirements(SPEC, RiskTier.T1).open_questions if x.blocking]
    assert len(apply_requirements(t2, RiskTier.T2).open_questions) == len(t2.open_questions)  # idempotent


def test_shall_vs_shall_not() -> None:
    s = SpecDraft(goal="Notify users", acceptance=[ac(1, "WHEN an order ships THE SYSTEM SHALL send an email to the customer")],
                  behaviours=[Behaviour(id="BHV-1", ears="WHEN an order ships THE SYSTEM SHALL NOT send an email to the customer")])
    assert any("forbids" in c for c in contradictions(s))
    assert contradictions(SpecDraft(goal="Audit events", acceptance=[ac(1, "WHEN x THE SYSTEM SHALL log the event")])) == []


def test_requirements_survive_the_proto_round_trip() -> None:
    s = apply_requirements(SPEC, RiskTier.T2)
    back, _ = spec_from_pb(spec_to_pb(s), RiskTier.T2)
    assert [r.id for r in back.requirements] == [r.id for r in s.requirements]
