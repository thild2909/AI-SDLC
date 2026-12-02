"""UI acceptance criteria get UI verification methods (e2e; a11y from T3) — also when a model draft omits them."""
from msn_ai.decision.profiles import RiskTier
from msn_ai.product.spec import ensure_ui_methods, methods_for, normalize_draft


def test_deterministic_ui_methods_by_tier() -> None:
    assert "e2e" not in methods_for("WHEN the user clicks the reset button THE SYSTEM SHALL send an email", RiskTier.T1)
    t2 = methods_for("WHEN the user clicks the reset button THE SYSTEM SHALL send an email", RiskTier.T2)
    assert "e2e" in t2 and "a11y" not in t2
    t3 = methods_for("WHEN the user opens the reset page THE SYSTEM SHALL show the form", RiskTier.T3)
    assert {"e2e", "a11y"} <= set(t3)


def test_model_draft_with_only_unit_tests_is_fixed_up() -> None:
    raw = {"goal": "Users can reset their password", "acceptance": [{"statement": "WHEN the user submits the form THE SYSTEM SHALL show a confirmation", "given": "a user on the reset page", "when": "they submit the form", "then": "a confirmation is shown", "verification_methods": ["unit_test"]},
                          {"statement": "WHEN the token is expired THE SYSTEM SHALL reject it", "given": "an expired token", "when": "it is used", "then": "it is rejected", "verification_methods": ["unit_test"]}]}
    d = normalize_draft(raw, RiskTier.T2)
    assert "e2e" in d.acceptance[0].verification_methods
    assert "e2e" not in d.acceptance[1].verification_methods


def test_existing_ui_method_kept_and_vietnamese_ui_words() -> None:
    assert ensure_ui_methods("the page renders", ["visual"], RiskTier.T2) == ["visual"]
    assert "e2e" in ensure_ui_methods("Khi người dùng bấm nút đặt lại, hệ thống gửi email", ["unit_test"], RiskTier.T2)
