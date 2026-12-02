"""Autonomous runs: assumption answers are never requirements; plain requests yield ACs; named files are owned."""
import pytest

from msn_ai.core.vocabulary import AgentRole, ProofLevel, RiskTier, SideEffect, coerce_level, coerce_role
from msn_ai.product.models import QA
from msn_ai.product.planning import named_paths, rule_plan
from msn_ai.product.spec import rule_draft, user_answer

REQ = ("Add a hello.py script\nCreate hello.py at the repo root that prints exactly: Hello, MSN. "
       "Add test_hello.py (pytest) asserting the output.")


def test_assumption_and_deferral_answers_are_not_requirements() -> None:
    for a in ("[autopilot assumption] I will list the acceptance criteria", "I will list WHEN/SHALL statements",
              "Derive behaviours from the acceptance criteria", "A single component (name it)", "  "):
        assert user_answer(QA(question_id="Q-acceptance", answer=a)) == "", a
    assert user_answer(QA(question_id="Q-acceptance", answer="Totals are shown in VND")) == "Totals are shown in VND"


def test_plain_request_yields_acceptance_criteria_and_clean_goal() -> None:
    qa = [QA(question_id="Q-acceptance", answer="[autopilot assumption] I will list the acceptance criteria"),
          QA(question_id="Q-goal", answer="[autopilot assumption] Outcome stated as a measurable user/business result")]
    d = rule_draft(REQ, qa, RiskTier.T0)
    assert [a.statement for a in d.acceptance][1:] == ["Create hello.py at the repo root that prints exactly: Hello, MSN.",
                                                       "Add test_hello.py (pytest) asserting the output."]
    assert "autopilot" not in d.goal and all("autopilot" not in a.statement for a in d.acceptance)


def test_named_files_are_owned_and_greenfield_slices_build_on_the_scaffold() -> None:
    assert named_paths("Create hello.py and src/app/main.ts, e.g. Hello, MSN.") == ["hello.py", "src/app/main.ts"]
    plan = rule_plan(rule_draft(REQ, [], RiskTier.T0), RiskTier.T0, "wi")
    dev = next(t for t in plan.tasks if t.role is AgentRole.DEVELOPER)
    assert {"hello.py", "test_hello.py", "package.json", ".msn/**"} <= set(dev.ownership_paths)
    assert dev.ownership_paths[0] == "src/hello/**"


def test_tolerant_model_values() -> None:
    assert coerce_role("Backend Engineer") is AgentRole.BACKEND and coerce_role("QA") is AgentRole.QA
    assert coerce_role("Frontend Developer") is AgentRole.FRONTEND and coerce_role("Software Engineer") is AgentRole.DEVELOPER
    assert coerce_role("Data Modeler") is AgentRole.DATABASE and coerce_role("Monitoring") is AgentRole.MONITORING
    with pytest.raises(ValueError):
        coerce_role("wizard")
    assert coerce_level(ProofLevel, "P2 (unit tests)", ProofLevel.P1) is ProofLevel.P2
    assert coerce_level(SideEffect, "?", SideEffect.SE1) is SideEffect.SE1


def test_project_root_files_have_no_root_globs() -> None:
    # the orchestrator's critic treats a root-level glob (empty static prefix, e.g. "tsconfig.*.json") as overlapping
    # every other ownership path, which rejected every plan with parallel slices
    from msn_ai.product.planning import PROJECT_ROOT_FILES
    assert all("*" not in p.split("/")[0] for p in PROJECT_ROOT_FILES)


def test_missing_behaviour_layer_is_derived_from_acceptance_criteria() -> None:
    from msn_ai.product.spec import normalize_draft
    raw = {"goal": "Track money", "acceptance": [
        {"statement": "Reject non-positive amounts", "given": "an account", "when": "a transaction with amount <= 0 is posted",
         "then": "respond 400 with an error message", "verification_methods": ["api_test"]}]}
    s = normalize_draft(raw, RiskTier.T2)
    assert [b.ears for b in s.behaviours] == ["WHEN a transaction with amount <= 0 is posted THE SYSTEM SHALL respond 400 with an error message"]
