"""Human-readable task descriptions (what, why, done when) for every planned task.

The console used to show a plan as a list of bare titles ("Code review against the spec and architecture rules"), so a
reader could not tell what a task does for *this* work item or when it is finished. The model planner is asked for a
`description`; this module fills it whenever the model left it empty and for every rule-planned task, from the role,
the acceptance criteria the task serves, the paths it owns and its output contract. Descriptions are presentation only:
they are excluded from the plan hash (models.HASH_EXCLUDED_FIELDS), so filling them never changes a sealed plan.

Writing rules follow the humanizer skill (agents/skills/humanizer.md): purpose first, concrete, plain words.
"""
from __future__ import annotations

from msn_ai.core.vocabulary import AgentRole

from .models import PlannedTask, SpecDraft, WorkPlan

MAX_DESCRIPTION_CHARS = 1200
_MAX_AC_LISTED = 3
_MAX_PATHS_LISTED = 4

# role → (what the task does, when it is done). Phrased for a reader who never saw the plan.
_ROLE_TEXT: dict[AgentRole, tuple[str, str]] = {
    AgentRole.ARCHITECT: ("Designs the structure the other tasks build on: components, boundaries and the interfaces "
                          "between them.", "the design or interface contract is written and the implementation tasks "
                          "can start from it."),
    AgentRole.SECURITY: ("Looks for ways this change could be abused (threat model) and checks the result for security "
                         "issues.", "each threat has a mitigation or an explicit, recorded acceptance."),
    AgentRole.DESIGNER: ("Specifies the screens, user flows and states (empty, loading, error) before any UI code is "
                         "written.", "every screen and state the requirement needs is specified."),
    AgentRole.DATABASE: ("Models the data: tables, relations, indexes and a reversible migration.",
                         "the data model and migration are written and the migration can be rolled back."),
    AgentRole.DEVELOPER: ("Implements the change in the code, with unit tests.",
                          "the code and its tests are in place and the listed acceptance criteria pass."),
    AgentRole.BACKEND: ("Implements the server side: API, data access and business logic, with tests.",
                        "the API behaves as specified and its tests pass."),
    AgentRole.FRONTEND: ("Implements the user interface as specified, with tests.",
                         "the screens behave as specified and their tests pass."),
    AgentRole.AI_ENGINEER: ("Builds the AI feature (prompts, retrieval or agents) with versioned prompts and an offline "
                            "evaluation.", "the evaluation meets its threshold."),
    AgentRole.INTEGRATION: ("Connects the third-party system behind an adapter, with retries and idempotency.",
                            "the integration works against the contract, including its failure cases."),
    AgentRole.QA: ("Tests the delivered behaviour against the acceptance criteria.",
                   "each listed criterion has a test with a recorded result."),
    AgentRole.TEST_PLANNER: ("Plans the test scenarios for each acceptance criterion before tests are automated.",
                             "every criterion has at least one planned scenario, including edge cases."),
    AgentRole.REVIEWER: ("Reviews the code changes against the spec, the architecture rules and the team's conventions.",
                         "findings are recorded and blocking ones are fixed."),
    AgentRole.VERIFIER: ("Independently re-checks the evidence produced by the other tasks; it never trusts their "
                         "claims.", "every criterion has a verdict backed by evidence."),
    AgentRole.DEVOPS: ("Changes build, deployment or infrastructure through reviewed configuration (IaC).",
                       "the pipeline or environment change is applied and verified."),
    AgentRole.DOCS: ("Updates the documentation so it matches the delivered behaviour.",
                     "the affected docs describe the new behaviour."),
    AgentRole.RELEASE: ("Prepares the release: notes, rollout and rollback plan.",
                        "the release package is complete with its gate evidence."),
    AgentRole.COMPLIANCE: ("Reviews privacy, personal data, consent, retention and audit requirements; read-only.",
                           "each finding is recorded with its required action."),
    AgentRole.PRODUCT: ("Clarifies the intent, scope and value of the change.", "the open product questions are "
                        "answered."),
    AgentRole.BA: ("Turns the intent into testable acceptance criteria.", "every behaviour has a testable criterion."),
    AgentRole.ESTIMATOR: ("Estimates the effort with a range, a confidence and its assumptions.",
                          "the estimate and its assumptions are recorded."),
    AgentRole.SUPERVISOR: ("Reviews the team's results together and sends each defect back to its owner.",
                           "no open defect is left without an owner."),
}
_GENERIC = ("Carries out this step of the plan.", "its output is recorded with evidence.")


def _clip(text: str, n: int, keep_lines: bool = False) -> str:
    if keep_lines:  # the model's own paragraphs / bullets stay (the console renders line breaks)
        text = "\n".join(" ".join(line.split()) for line in text.strip().splitlines())
    else:
        text = " ".join(text.split())
    return text if len(text) <= n else text[: n - 1].rstrip() + "…"


def rule_description(task: PlannedTask, spec: SpecDraft | None) -> str:
    what, done = _ROLE_TEXT.get(task.role, _GENERIC)
    parts = [what]
    acs = {a.ac_id: a.statement for a in (spec.acceptance if spec else [])}
    refs = [r for r in task.acceptance_refs if r]
    if refs:
        listed = [f"{r} ({_clip(acs[r], 140)})" if r in acs else r for r in refs[:_MAX_AC_LISTED]]
        more = f" and {len(refs) - _MAX_AC_LISTED} more" if len(refs) > _MAX_AC_LISTED else ""
        parts.append(f"Why: it delivers {', '.join(listed)}{more}.")
    elif spec and spec.goal:
        parts.append(f"Why: it serves the goal \"{_clip(spec.goal, 200)}\".")
    if task.output_contract:
        parts.append(f"Output: {task.output_contract}, which later tasks build against.")
    if task.ownership_paths:
        paths = ", ".join(task.ownership_paths[:_MAX_PATHS_LISTED])
        more = " …" if len(task.ownership_paths) > _MAX_PATHS_LISTED else ""
        parts.append(f"Works in: {paths}{more}.")
    parts.append(f"Done when {done}")
    return " ".join(parts)


REVISION_LEAD = "Revision requested by the reviewer:"


def revision_paragraph(guidance: str) -> str:
    return f"{REVISION_LEAD} {_clip(guidance, 600)}"


def describe_tasks(plan: WorkPlan, spec: SpecDraft | None = None) -> WorkPlan:
    """Every task gets a description: the model's (trimmed) when it wrote one, otherwise the rule text. A re-plan for
    reviewer feedback (WorkPlan.revision_guidance) adds a short "Revision requested by the reviewer: ..." paragraph to
    every task that produces code or tests (planning.BUILDER_ROLES: builders, QA, DevOps, docs)."""
    from .planning import BUILDER_ROLES  # planning imports models only; keep describe importable on its own

    guidance = plan.revision_guidance
    tasks = []
    for t in plan.tasks:
        desc = _clip(t.description, MAX_DESCRIPTION_CHARS, keep_lines=True) if t.description.strip() else rule_description(t, spec)
        if guidance and t.role in BUILDER_ROLES and REVISION_LEAD not in desc:
            desc = f"{desc}\n\n{revision_paragraph(guidance)}"
        tasks.append(t if desc == t.description else t.model_copy(update={"description": desc}))
    return plan.model_copy(update={"tasks": tasks})
