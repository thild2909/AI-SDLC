"""Spec drafting validation, planning (DAG, contract-first, consensus), fresh-session replay scoring."""
from __future__ import annotations

import json

import pytest
from dspy.utils import DummyLM
from msn_ai.core.vocabulary import AgentRole, ProofLevel, RiskTier, SideEffect
from msn_ai.product import QA, AcceptanceCriterion, Behaviour, ProductIntelligence, SpecDraft, WorkPlan
from msn_ai.product.convert import plan_from_pb, plan_tier_from_pb, plan_to_pb
from msn_ai.product.models import PlannedTask, TaskBudget
from msn_ai.product.planning import consensus, critique, ownership_conflict, rule_plan
from msn_ai.product.replay import rule_replay, score_replay
from msn_ai.product.spec import SpecBlocked, normalize_draft, rule_draft
from pydantic import ValidationError

from .conftest import CLEAR_REQUEST, VAGUE_REQUEST

B = TaskBudget(tokens=1, usd=1, wall_clock_sec=1, tool_calls=1)


# ------------------------------------------------------------------ spec
def test_rule_draft_four_layers(clear_request: str) -> None:
    s = rule_draft(clear_request, [], RiskTier.T2)
    assert s.goal.startswith("Add password reset")
    assert len(s.acceptance) == 4 and all(a.min_proof_level is ProofLevel.P3 for a in s.acceptance)
    # readable EARS sentences: "When <condition>, <outcome>." (no upper-case WHEN / THE SYSTEM SHALL keywords)
    assert all(b.ears.startswith("When ") and ", " in b.ears and "SHALL" not in b.ears for b in s.behaviours)
    assert "SMS reset" in s.non_goals and any("must not" in r for r in s.rules)
    ac3 = s.acceptance[2]
    assert ac3.when == "an unknown email is submitted" and ac3.then.startswith("the response is 202")
    assert "api_test" in s.acceptance[1].verification_methods


def test_spec_requires_acceptance_criteria() -> None:
    with pytest.raises(SpecBlocked):
        rule_draft(VAGUE_REQUEST, [], RiskTier.T1)
    s = rule_draft(VAGUE_REQUEST, [QA(question_id="Q-acceptance", answer="Users can log in with SSO within 2 seconds")],
                   RiskTier.T1)
    assert len(s.acceptance) == 1 and s.acceptance[0].min_proof_level is ProofLevel.P2
    with pytest.raises(ValidationError):
        SpecDraft(goal="goal", acceptance=[])


def test_acceptance_methods_validated() -> None:
    base = dict(ac_id="AC-1", statement="the thing returns 200", given="g", when="w", then="t")
    with pytest.raises(ValidationError):
        AcceptanceCriterion(**base, verification_methods=["vibes"], min_proof_level=ProofLevel.P1)  # type: ignore[list-item]
    with pytest.raises(ValidationError):  # unit tests cannot prove P3
        AcceptanceCriterion(**base, verification_methods=["unit_test"], min_proof_level=ProofLevel.P3)
    with pytest.raises(ValidationError):
        AcceptanceCriterion(**base, verification_methods=[], min_proof_level=ProofLevel.P1)
    assert AcceptanceCriterion(**base, verification_methods=["api_test"], min_proof_level=ProofLevel.P3)
    with pytest.raises(ValidationError):
        Behaviour(id="BHV-1", ears="the button is blue")


def test_normalize_model_draft_applies_code_invariants() -> None:
    raw = {"goal": "Reset password", "behaviours": ["WHEN x THE SYSTEM SHALL y", "not ears"],
           "acceptance": [{"statement": "reset link expires after 1 hour", "given": "a link", "when": "1h passes",
                           "then": "it is rejected", "verification_methods": ["unit_test", "bogus"],
                           "min_proof_level": "P1"}]}
    s = normalize_draft(raw, RiskTier.T2)
    a = s.acceptance[0]
    assert a.min_proof_level is ProofLevel.P3 and "integration_test" in a.verification_methods
    assert "bogus" not in a.verification_methods and len(s.behaviours) == 1


def test_dspy_draft_spec_with_dummy_lm() -> None:
    spec = {"goal": "Reset password by email", "behaviours": ["WHEN a reset is requested THE SYSTEM SHALL send a link"],
            "acceptance": [{"statement": "a reset email is sent within 60 seconds", "given": "a user",
                            "when": "they request a reset", "then": "an email is sent within 60 seconds",
                            "verification_methods": ["api_test"], "min_proof_level": "P3"}],
            "open_questions": [{"text": "Which email provider?", "blocking": False}]}
    pi = ProductIntelligence(lm=DummyLM([{"spec": json.dumps(spec)}]))
    s = pi.draft_spec("Reset password by email", [], RiskTier.T2)
    assert s.goal == "Reset password by email" and s.acceptance[0].ac_id == "AC-1"
    assert s.open_questions[0].id == "OQ-1" and len(s.open_questions) > 1  # rule-detected gaps merged in


# ------------------------------------------------------------------ plan
def _spec(tier: RiskTier = RiskTier.T2) -> SpecDraft:
    return rule_draft(CLEAR_REQUEST, [], tier)


def test_plan_is_dag_and_contract_first() -> None:
    # an existing codebase (touched paths known): vertical slices fan out; a greenfield plan builds slices on the
    # scaffold of the first one (test_greenfield_slices_build_on_the_scaffold)
    plan = ProductIntelligence().plan_work(_spec(), RiskTier.T2, "WI-1", touched_paths=["src/auth/login.ts"])
    order = plan.topological_order()
    assert order[0] == "T-contract" and plan.plan_hash == plan.compute_hash()
    contract = plan.task("T-contract")
    assert contract.output_contract == "contract://WI-1/interface" and contract.side_effect_class is SideEffect.SE0
    impl = (AgentRole.DEVELOPER, AgentRole.BACKEND, AgentRole.FRONTEND)
    for t in plan.tasks:
        if t.role in (*impl, AgentRole.QA, AgentRole.DOCS):
            assert "T-contract" in plan.ancestors(t.id), t.id
    # API / data slices go to the backend specialist, after the contract and the data model (T-data)
    devs = [t for t in plan.tasks if t.role in impl]
    assert all(t.role is AgentRole.BACKEND for t in devs) and all("T-data" in plan.ancestors(t.id) for t in devs)
    assert len(devs) == 2 and not plan.ordered(devs[0].id, devs[1].id)  # vertical slices fan out
    assert not ownership_conflict(devs[0].ownership_paths, devs[1].ownership_paths)
    assert not plan.consensus_required and not critique(plan, [a.ac_id for a in _spec().acceptance], RiskTier.T2)


def test_t1_single_slice_gets_contract_threat_model_and_test_plan() -> None:
    spec = rule_draft("Fix rounding\n- Given 2.345 when rounded then 2.35 is shown", [], RiskTier.T1)
    plan = ProductIntelligence().plan_work(spec, RiskTier.T1, "WI-2")
    assert [t.role for t in plan.tasks] == [AgentRole.ARCHITECT, AgentRole.SECURITY, AgentRole.DEVELOPER,
                                            AgentRole.TEST_PLANNER, AgentRole.VERIFIER]
    assert not plan.consensus_required and plan.consensus_agreed
    assert set(plan.task("T-01-dev").depends_on) == {"T-contract", "T-threat"}
    assert set(plan.task("T-verify").depends_on) == {"T-01-dev", "T-test-plan"}


def test_every_plan_ends_with_verifier_waiting_for_all_builders() -> None:
    for tier in (RiskTier.T2, RiskTier.T3):
        plan = ProductIntelligence().plan_work(_spec(tier), tier, "WI-V")
        assert plan.sinks() == ["T-verify"]
        builders = {t.id for t in plan.tasks if t.role in (AgentRole.DEVELOPER, AgentRole.BACKEND, AgentRole.FRONTEND,
                                                            AgentRole.QA, AgentRole.DOCS)}
        assert builders <= plan.ancestors("T-verify")
        assert plan.task("T-verify").side_effect_class is SideEffect.SE0


def test_t3_consensus_with_premortem() -> None:
    plan = ProductIntelligence().plan_work(_spec(RiskTier.T3), RiskTier.T3, "WI-3")
    assert plan.consensus_required and plan.consensus_agreed and plan.pre_mortem
    assert plan.rounds[0].architect == "accepted"
    assert {"T-threat", "T-secreview"} <= {t.id for t in plan.tasks}
    assert "T-threat" in plan.ancestors("T-01-be") and "T-data" in plan.ancestors("T-01-be")
    assert plan.consensus_notes[0] == "risk_tier=T3" and any(n.startswith("pre-mortem") for n in plan.consensus_notes)


def test_consensus_repairs_defective_plan() -> None:
    spec = _spec(RiskTier.T3)
    bad = WorkPlan(risk_tier=RiskTier.T3, tasks=[
        PlannedTask(id="A", role=AgentRole.DEVELOPER, title="impl part a", acceptance_refs=["AC-1"],
                    ownership_paths=["src/**"], budget=B),
        PlannedTask(id="B", role=AgentRole.DEVELOPER, title="impl part b", acceptance_refs=["AC-2", "AC-99"],
                    ownership_paths=["src/auth/**"], budget=B),
    ])
    findings = critique(bad, [a.ac_id for a in spec.acceptance], RiskTier.T3)
    assert any("contract-first" in f for f in findings) and any("concurrently" in f for f in findings)
    assert any("AC-3 is not covered" in f for f in findings) and any("AC-99" in f for f in findings)
    fixed = consensus(bad, spec, RiskTier.T3, "WI-4")
    assert fixed.consensus_agreed and len(fixed.rounds) >= 2 and not fixed.rounds[0].resolved
    assert fixed.ordered("A", "B") and "T-contract" in fixed.ancestors("A")


def test_cycle_is_rejected() -> None:
    with pytest.raises(ValidationError, match="cycle"):
        WorkPlan(tasks=[PlannedTask(id="A", role=AgentRole.DEVELOPER, title="aaa", depends_on=["B"], budget=B),
                        PlannedTask(id="B", role=AgentRole.DEVELOPER, title="bbb", depends_on=["A"], budget=B)])
    with pytest.raises(ValidationError):
        WorkPlan(tasks=[PlannedTask(id="A", role=AgentRole.DEVELOPER, title="aaa", depends_on=["Z"], budget=B)])


def test_dspy_plan_validated_then_consensus() -> None:
    tasks = [{"id": "T-1", "role": "developer", "title": "Build everything", "acceptance_refs": ["AC-1"],
              "ownership_paths": ["src/**"]},
             {"id": "T-2", "role": "qa", "title": "Test everything", "acceptance_refs": ["AC-2"],
              "ownership_paths": ["src/tests/**"]}]
    critic = {"findings": ["T-1 is too large"], "pre_mortem": ["email provider outage"]}
    pi = ProductIntelligence(lm=DummyLM([{"tasks": json.dumps(tasks)}, critic]))
    plan = pi.plan_work(_spec(RiskTier.T3), RiskTier.T3, "WI-5")
    assert plan.consensus_agreed and "T-contract" in plan.ancestors("T-1") and plan.ordered("T-1", "T-2")
    assert any(n == "model critic: T-1 is too large" for n in plan.consensus_notes)
    assert plan.rounds[0].planner.startswith("model planner")


def test_invalid_dspy_plan_falls_back_to_rule_plan() -> None:
    tasks = [{"id": "T-1", "role": "wizard", "title": "magic"}]
    pi = ProductIntelligence(lm=DummyLM([{"tasks": json.dumps(tasks)}]))
    plan = pi.plan_work(_spec(), RiskTier.T2, "WI-6")
    assert plan.tasks[0].id == "T-contract" and pi.fallbacks


def test_plan_proto_roundtrip_keeps_tier() -> None:
    plan = rule_plan(_spec(RiskTier.T3), RiskTier.T3, "WI-7").sealed()
    pb = plan_to_pb(plan)
    assert plan_tier_from_pb(pb) is RiskTier.T3
    back = plan_from_pb(pb)
    assert back.plan_hash == plan.plan_hash and [t.id for t in back.tasks] == [t.id for t in plan.tasks]


# ------------------------------------------------------------------ replay
def test_replay_consistent_spec_scores_high(clear_request: str) -> None:
    res = rule_replay(rule_draft(clear_request, [], RiskTier.T2))
    assert res.score >= 0.8 and res.source == "rule"


def test_replay_inconsistent_spec_scores_low_with_gaps() -> None:
    s = rule_draft(CLEAR_REQUEST, [], RiskTier.T2)
    broken = s.model_copy(update={"behaviours": [Behaviour(id="BHV-1",
                                                           ears="WHEN an admin exports invoices THE SYSTEM SHALL "
                                                                "produce a CSV file")]})
    res = rule_replay(broken)
    assert res.score < 0.5 and res.gaps
    assert any("AC-1 cannot be reconstructed" in g for g in res.gaps)
    assert any("BHV-1 is not implied" in g for g in res.gaps)
    no_bhv = rule_replay(s.model_copy(update={"behaviours": []}))
    assert no_bhv.behaviour_recall == 0.0 and any("no EARS" in g for g in no_bhv.gaps)


def test_replay_with_dummy_lm_uses_independent_reconstruction(clear_request: str) -> None:
    s = rule_draft(clear_request, [], RiskTier.T2)
    acs = [f"given {a.given} when {a.when} then {a.then}" for a in s.acceptance[:2]]
    bhs = [b.ears for b in s.behaviours]
    lm = DummyLM([{"reconstructed": json.dumps(acs)}, {"reconstructed": json.dumps(bhs)}])
    res = ProductIntelligence(lm=lm).replay_spec(s)
    # the model sample reconstructs half the ACs (0.75); the deterministic twin reconstructs the spec fully, and the
    # better of the two independent reconstructions decides (a single noisy sample no longer flips G1)
    rule = rule_replay(s)
    assert rule.score > 0.75 and res.source == "rule" and res.score == rule.score
    lm2 = DummyLM([{"reconstructed": json.dumps(acs)}, {"reconstructed": json.dumps(bhs)}])
    model_only = score_replay(s, acs, bhs, source="model")
    assert model_only.ac_recall == 0.5 and model_only.behaviour_recall == 1.0 and model_only.score == 0.75
    assert ProductIntelligence(lm=lm2).replay_spec(s).score == max(0.75, rule.score)
