"""Risk tier rule twin — table-driven (ported cases from aeip decision-plane tests + docs/03 §3.1)."""
from __future__ import annotations

import pytest
from msn_ai.core.vocabulary import DecidedBy, RiskTier
from msn_ai.decision import DecisionPlane, RiskFlags, RiskSignals, default_plane, derive_modules, risk_rule

CASES: list[tuple[str, RiskSignals, RiskTier, str]] = [
    ("docs only", RiskSignals("Fix typo", touched_paths=("README.md", "docs/guide.md")), RiskTier.T0, "documentation-only"),
    ("no paths default", RiskSignals("Add button"), RiskTier.T1, "default T1"),
    ("single module", RiskSignals("Add button", touched_paths=("src/ui/button.tsx",)), RiskTier.T1, "single module"),
    ("cross module", RiskSignals("Rename field", touched_paths=("services/a/x.py", "services/b/y.py")), RiskTier.T2,
     "2 modules"),
    ("auth path", RiskSignals("Refactor", touched_paths=("src/auth/session.ts",)), RiskTier.T3, "sensitive path (auth)"),
    ("payment path", RiskSignals("Refactor", touched_paths=("src/billing/invoice.ts",)), RiskTier.T3, "payment"),
    ("migration sql", RiskSignals("Add column", touched_paths=("db/postgres/migrations/0012_x.sql",)), RiskTier.T3, "migration"),
    ("secrets env", RiskSignals("Rotate", touched_paths=("config/.env.production",)), RiskTier.T3, "secrets"),
    ("pem key", RiskSignals("Add cert", touched_paths=("deploy/tls/server.pem",)), RiskTier.T3, "secrets"),
    ("pii path", RiskSignals("Export", touched_paths=("src/gdpr/export.py",)), RiskTier.T3, "pii"),
    ("infra path", RiskSignals("Bump", touched_paths=("terraform/main.tf",)), RiskTier.T2, "infra"),
    ("auth keyword", RiskSignals("Add SSO login for admins"), RiskTier.T3, "keyword (auth)"),
    ("payment keyword", RiskSignals("Refunds for orders"), RiskTier.T3, "keyword (payment)"),
    ("prod data keyword", RiskSignals("Fix", "backfill in the production database"), RiskTier.T4, "production data"),
    ("compliance keyword", RiskSignals("PCI-DSS logging"), RiskTier.T4, "compliance"),
    ("prod data flag", RiskSignals("Fix", flags=RiskFlags(production_data=True)), RiskTier.T4, "production data impact"),
    ("external flag", RiskSignals("Fix", flags=RiskFlags(external_facing=True)), RiskTier.T2, "external-facing"),
    ("migration flag", RiskSignals("Fix", flags=RiskFlags(data_migration=True)), RiskTier.T3, "data migration"),
    ("module count from KG", RiskSignals("Fix", touched_paths=("src/a.py",), modules_affected=3), RiskTier.T2,
     "3 modules"),
    ("project floor", RiskSignals("Fix", touched_paths=("src/a.py",), project_risk_floor=RiskTier.T2), RiskTier.T2,
     "project risk floor"),
    ("docs with keyword stays", RiskSignals("Document password policy", touched_paths=("docs/sec.md",)), RiskTier.T3,
     "keyword"),
    ("no false positive authors", RiskSignals("Update", touched_paths=("src/authors/list.py",)), RiskTier.T1,
     "single module"),
]


@pytest.mark.parametrize(("name", "signals", "tier", "reason"), CASES, ids=[c[0] for c in CASES])
def test_risk_rule_table(name: str, signals: RiskSignals, tier: RiskTier, reason: str) -> None:
    out = risk_rule(signals)
    assert out.decision is tier, (name, out)
    assert any(reason in r for r in out.reasons), out.reasons


def test_derive_modules() -> None:
    assert derive_modules(["services/a/x.py", "services/a/y.py"]) == 1
    assert derive_modules(["services/a/x.py", "services/b/y.py", "README"]) == 3


def test_human_override_wins_and_is_recorded_as_human() -> None:
    plane = default_plane(DecisionPlane())
    rec = plane.decide("risk_tier", RiskSignals("Login", human_override=(RiskTier.T2, "user:lead", "reviewed")), "t1")
    assert rec.decision is RiskTier.T2 and rec.decided_by is DecidedBy.HUMAN
    assert rec.reasons[0].startswith("human override by user:lead")
    assert rec.rule_output.decision is RiskTier.T3  # rule twin still ran
