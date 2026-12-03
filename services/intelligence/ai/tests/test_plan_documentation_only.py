"""Documentation-only work items (2026-12-03: "twelve Markdown documents under docs/" was planned as nine developer
slices owning src/<slice>/** "with unit tests", no task owned docs/**, so the documents could never be written)."""
import itertools

from msn_ai.core.vocabulary import AgentRole, RiskTier
from msn_ai.product.models import AcceptanceCriterion, SpecDraft
from msn_ai.product.planning import consensus, documentation_only, rule_plan


def ac(i: int, statement: str) -> AcceptanceCriterion:
    return AcceptanceCriterion(ac_id=f"AC-{i}", statement=statement, given="the approved artefacts", when="the run ends",
                               then="it holds", verification_methods=["manual_review", "unit_test"],
                               min_proof_level="P1")


DOCS_SPEC = SpecDraft(
    goal="Produce the complete v1 design package as twelve Markdown documents under docs for the personal finance web app.",
    acceptance=[
        ac(1, "All design content traces to the approved source artefacts and adds no new decisions."),
        ac(2, "The database design document fully describes the six core tables and their keys, rules and indexes."),
        ac(3, "The database design document includes a Mermaid entity relationship diagram."),
        ac(4, "The API specification covers every feature area with request, response, status codes and error shape."),
        ac(5, "The screen map names every screen, each v1 feature entry point and the narrow and wide layouts."),
        ac(6, "The run continues through spec, plan and design review at autonomy L4 and records its decisions."),
        ac(7, "All twelve named Markdown files exist under docs with substantive content."),
    ],
    non_goals=["No production code, tests, src or tests paths, executable artefacts or deployment work",
               "No UI implementation or visual asset production"],
)

CODE_SPEC = SpecDraft(goal="Users can reset their password", acceptance=[
    ac(1, "WHEN the user submits the reset form THE SYSTEM SHALL email a reset link"),
    ac(2, "WHEN the token is expired THE SYSTEM SHALL reject it")])


def test_documentation_only_detection() -> None:
    assert documentation_only(DOCS_SPEC)
    assert not documentation_only(CODE_SPEC)
    # a spec naming a code file is never documentation-only, even when it also asks for docs
    mixed = DOCS_SPEC.model_copy(update={"acceptance": [*DOCS_SPEC.acceptance, ac(8, "Update src/app/main.ts to link the docs")]})
    assert not documentation_only(mixed)
    # without an explicit "no code" non-goal: every AC must be about a document
    plain = DOCS_SPEC.model_copy(update={"non_goals": []})
    assert not documentation_only(plain)  # AC-1 / AC-5 / AC-6 do not name a document
    assert documentation_only(plain.model_copy(update={"acceptance": [a for a in plain.acceptance if a.ac_id not in ("AC-1", "AC-5", "AC-6")]}))


def test_documentation_plan_writes_docs_only() -> None:
    for tier in (RiskTier.T1, RiskTier.T2, RiskTier.T3):
        plan = consensus(rule_plan(DOCS_SPEC, tier, "wi1"), DOCS_SPEC, tier, "wi1")
        writers = [t for t in plan.tasks if t.role is AgentRole.DOCS]
        assert writers, tier
        assert all("docs/**" in t.ownership_paths for t in writers)
        assert not any(p.startswith(("src/", "tests/")) for t in plan.tasks for p in t.ownership_paths), tier
        assert not any(t.role in (AgentRole.DEVELOPER, AgentRole.FRONTEND, AgentRole.BACKEND, AgentRole.QA) for t in plan.tasks)
        design = {t.id for t in plan.tasks} & {"T-contract", "T-threat", "T-data", "T-design"}
        # T3+ keeps the critic's hard floors (contract-first, threat model); below, a document set has no design stage
        assert design == (set() if tier in (RiskTier.T1, RiskTier.T2) else {"T-contract", "T-threat"}), tier
        assert "with unit tests" not in " ".join(t.title for t in writers)
        # every AC is written by exactly one docs task; the writers share docs/** so they run one after another
        assert sorted(r for t in writers for r in t.acceptance_refs) == sorted(a.ac_id for a in DOCS_SPEC.acceptance)
        for prev, nxt in itertools.pairwise(writers):
            assert prev.id in nxt.depends_on
        assert any(t.role is AgentRole.VERIFIER for t in plan.tasks)


def test_code_plans_unchanged() -> None:
    plan = rule_plan(CODE_SPEC, RiskTier.T1, "wi1")
    assert any(t.role is AgentRole.DEVELOPER for t in plan.tasks)
    assert any(t.id == "T-contract" for t in plan.tasks)
