"""Work planning (docs/03 §5.1; Easy-Vibe EV7/EV9; OMC OM4).

- Vertical slices: each slice implements a group of ACs end-to-end, with disjoint ownership paths so slices fan out.
- Contract-first at every tier (SDLC deliverables: architecture + technical design for every work item): an architect
  task produces the interface contract first; every implementation/QA node depends on it (contract gate in the
  FeatureGraph). A threat model (security, STRIDE) runs after it at every tier too.
- T3+: planner → architect → critic consensus loop (≤3 rounds) with pre-mortem; findings are repaired by the
  planner deterministically; remaining findings mean consensus NOT agreed (plan approval must be refused).
- Design specialists (any tier): a database task models persisted data (T-data, data-model@1) whenever the spec has data
  ACs and a designer task the UI (T-design, ui-spec@1) whenever it has UI ACs. SDLC stages are strictly sequential:
  the data model and the UI spec gate EVERY builder (frontend, backend, integration, ai_engineer, developer, QA, ...),
  so no code is written before both designs exist. Builder split (T2+): slices split into frontend (UI ACs) and
  backend (API/data/logic ACs) builders; ambiguous or non-web slices and lower tiers keep the generalist developer.
- Re-planning (orchestrator ReplanNotePrefix): spec constraints "REPLAN CONTEXT: ..." are planner notes, never product
  constraints / NFRs; the latest human guidance in them is sealed into the plan (a `revision_guidance=` consensus note
  that is part of the plan hash) and shown to every builder / QA task (describe.describe_tasks).
- AI / integration slices (any tier): ACs about LLM/RAG/agents go to the ai_engineer, third-party integrations
  (webhooks, OAuth providers, payment gateways, external APIs, SDKs, sync) to the integration builder.
- Quality specialists: a test planner (T-test-plan, test-plan@1) at every tier (before the QA automation tasks at T2+);
  (T2+) a compliance review (T-compliance, compliance-review@1) when ACs/NFRs touch personal data, consent, retention, permissions or audit.
- Team supervisors (T2+, docs/modules/agent-organization.md): a `T-sup-<team>` task (team-review@1) for every team with
  ≥2 member tasks (always for development when frontend + backend/data are split); dependants of the members wait for
  the supervisor (development: instead of each builder).
"""
from __future__ import annotations

import re
from collections.abc import Sequence

from msn_ai.core.teams import ROLE_TEAM, UNSUPERVISED_ROLES, Team, supervisor_id
from msn_ai.core.vocabulary import AgentRole, RiskTier, SideEffect, at_least
from msn_ai.decision.profiles import TIER_PROFILES

from .models import (
    REVISION_NOTE_PREFIX,
    AcceptanceCriterion,
    ConsensusRound,
    PlannedTask,
    SpecDraft,
    TaskBudget,
    WorkPlan,
)
from .requirements import is_replan_note
from .text import AI_WORDS, API_WORDS, COMPLIANCE_WORDS, DATA_WORDS, INTEGRATION_WORDS, PERF_WORDS, UI_WORDS, slug

SLICE_SIZE = 3
MAX_ROUNDS = 3
READ_ONLY_ROLES = frozenset({AgentRole.ARCHITECT, AgentRole.SECURITY, AgentRole.REVIEWER, AgentRole.VERIFIER,
                             AgentRole.PLANNER, AgentRole.PRODUCT, AgentRole.BA, AgentRole.DESIGNER,
                             AgentRole.DATABASE, AgentRole.MONITORING, AgentRole.COMPLIANCE, AgentRole.TEST_PLANNER,
                             AgentRole.ESTIMATOR, AgentRole.SUPERVISOR})
#: builders that implement acceptance criteria in code (the generalist developer and the layer / domain specialists)
IMPL_ROLES = frozenset({AgentRole.DEVELOPER, AgentRole.FRONTEND, AgentRole.BACKEND, AgentRole.AI_ENGINEER,
                        AgentRole.INTEGRATION})
#: builders that publish the API they actually built (api-spec@1) when their task has API acceptance criteria
API_SPEC_ROLES = frozenset({AgentRole.BACKEND, AgentRole.INTEGRATION, AgentRole.AI_ENGINEER})
BUILDER_ROLES = frozenset({*IMPL_ROLES, AgentRole.QA, AgentRole.DEVOPS, AgentRole.DOCS})

#: "... | human guidance (user:x): make the login button blue | ..." inside a REPLAN CONTEXT constraint
_HUMAN_GUIDANCE = re.compile(r"human guidance(?:\s*\([^)]*\))?\s*:\s*(?P<g>.+?)(?=\s+\|\s+|$)", re.IGNORECASE | re.DOTALL)
MAX_GUIDANCE_CHARS = 1000


def replan_guidance(spec: SpecDraft) -> str:
    """The latest human guidance of the orchestrator's re-planning notes ("REPLAN CONTEXT: ... | human guidance
    (user:x): <text>"), "" when there is none."""
    latest = ""
    for c in spec.constraints:
        if is_replan_note(c):
            for m in _HUMAN_GUIDANCE.finditer(c):
                if m.group("g").strip():
                    latest = m.group("g")
    return " ".join(latest.split())[:MAX_GUIDANCE_CHARS]


def without_replan_context(spec: SpecDraft) -> SpecDraft:
    """The spec without the re-planning notes: they are planner input, never product constraints / NFRs."""
    kept = [c for c in spec.constraints if not is_replan_note(c)]
    return spec if len(kept) == len(spec.constraints) else spec.model_copy(update={"constraints": kept})


def tier_budget(tier: RiskTier, role: AgentRole) -> TaskBudget:
    p = TIER_PROFILES[tier]
    b = p.budget
    tool_calls = min(b.tool_calls, 120) if role in READ_ONLY_ROLES else b.tool_calls
    return TaskBudget(tokens=b.tokens, usd=b.usd, wall_clock_sec=b.wall_clock_sec, tool_calls=tool_calls,
                      repair_loops=p.repair_loops)


def needs_contract_first(spec: SpecDraft, tier: RiskTier, slices: int) -> bool:
    """Contract-first (SDLC stage 3) at every tier: every work item leaves an architecture / technical design record
    (design-note@1: interface contract, modules, decisions) — T0/T1 included. The orchestrator's critic enforces the
    floor from T3; below, the contract is planned by policy. (Signature kept for callers.)"""
    del spec, tier, slices
    return True


def needs_threat_model(tier: RiskTier) -> bool:
    """A threat model (security, STRIDE; security-report@1) is planned at every tier — the security design deliverable
    of every work item. The tier profile's `requires_threat_model` (T3+) stays the critic's hard floor."""
    del tier
    return True


DESIGN_ID = "T-design"


def ui_acceptance(spec: SpecDraft) -> list[str]:
    """ACs that describe user-facing UI (screens, forms, buttons, …) or are verified through the UI."""
    return [a.ac_id for a in spec.acceptance
            if UI_WORDS.search(a.statement) or any(m in ("e2e", "visual", "a11y") for m in a.verification_methods)]


def ui_design_task(spec: SpecDraft, tier: RiskTier, work_item_id: str, depends_on: Sequence[str] = ()) -> PlannedTask | None:
    """UI/UX design (SDLC stage 4) before any builder: changes with UI acceptance criteria (any tier) get a designer task
    (user flow, information architecture, wireframes, UI spec against the design system; output ui-spec@1). Its
    output contract makes it a gate every builder depends on; the orchestrator holds it for a design review."""
    refs = ui_acceptance(spec)
    if not refs:
        return None
    return PlannedTask(id=DESIGN_ID, role=AgentRole.DESIGNER, side_effect_class=SideEffect.SE0,
                       title="UI/UX design: user flow, information architecture, wireframes and UI spec",
                       depends_on=list(depends_on), acceptance_refs=refs, output_contract=f"ui://{work_item_id}/spec",
                       budget=tier_budget(tier, AgentRole.DESIGNER))


DATA_ID = "T-data"


def data_acceptance(spec: SpecDraft) -> list[str]:
    """ACs that store, read or change persisted data (database, tables, persistence, migrations, …)."""
    return [a.ac_id for a in spec.acceptance if DATA_WORDS.search(a.statement)]


def data_model_task(spec: SpecDraft, tier: RiskTier, work_item_id: str, depends_on: Sequence[str] = ()) -> PlannedTask | None:
    """Data modelling (SDLC stage 3) before the builders that touch persistence: changes with data acceptance (any tier)
    criteria get a database task (entities, relations/ERD, indexes, migration plan with `backward_compatible` flags and
    rollback steps, retention/PII; output data-model@1). Its output contract makes it a gate every builder
    depends on; the orchestrator holds it for a design review."""
    refs = data_acceptance(spec)
    if not refs:
        return None
    return PlannedTask(id=DATA_ID, role=AgentRole.DATABASE, side_effect_class=SideEffect.SE0,
                       title="Data model: entities, relations (ERD), indexes and migration plan with rollback steps",
                       depends_on=list(depends_on), acceptance_refs=refs, output_contract=f"data://{work_item_id}/model",
                       budget=tier_budget(tier, AgentRole.DATABASE))


def gates_builder(gate: PlannedTask, builder: PlannedTask) -> bool:
    """Whether `builder` must wait for the design gate `gate`. SDLC stages are strictly sequential: the UI spec
    (designer) and the data model (database) gate EVERY builder — frontend, backend, integration and ai_engineer
    included — like the interface contract and the threat model. Only the test plan is narrower: it gates QA only."""
    if gate.role is AgentRole.TEST_PLANNER:
        return builder.role is AgentRole.QA  # the test plan gates QA automation only
    return True


def is_design_gate(t: PlannedTask) -> bool:
    """A design gate every (matching) builder waits for: the interface contract, the data model, the UI spec. The test
    plan also publishes an output contract but runs after the API builders and gates QA only."""
    return bool(t.output_contract) and t.role is not AgentRole.TEST_PLANNER


def _is_ui(a: AcceptanceCriterion) -> bool:
    return bool(UI_WORDS.search(a.statement)) or any(m in ("e2e", "visual", "a11y") for m in a.verification_methods)


def _is_server(a: AcceptanceCriterion) -> bool:
    return (bool(API_WORDS.search(a.statement) or DATA_WORDS.search(a.statement))
            or "api_test" in a.verification_methods)


def is_ai(a: AcceptanceCriterion) -> bool:
    return bool(AI_WORDS.search(f"{a.statement} {a.then}"))


def is_integration(a: AcceptanceCriterion) -> bool:
    return bool(INTEGRATION_WORDS.search(f"{a.statement} {a.then}"))


def is_api(a: AcceptanceCriterion) -> bool:
    return "api_test" in a.verification_methods or bool(API_WORDS.search(a.statement))


def builder_split(acs: Sequence[AcceptanceCriterion], tier: RiskTier) -> list[tuple[AgentRole, list[AcceptanceCriterion]]]:
    """Which implementation role(s) build a group of ACs. Any tier: LLM/RAG/agent ACs → ai_engineer, third-party
    integration ACs → integration (an AC naming both goes to the ai_engineer). The rest (T2+; lower tiers keep the
    developer): UI-only → frontend; API/data (+ plain logic) without UI → backend; UI + API/data → frontend for the UI
    ACs and backend for the rest (an AC naming both goes to both); UI + plain logic, or neither (CLI, library,
    non-web) → developer. Backward compatible: anything ambiguous stays with the developer."""
    acs = list(acs)
    ai = [a for a in acs if is_ai(a)]
    integ = [a for a in acs if a not in ai and is_integration(a)]
    if ai or integ:
        rest = [a for a in acs if a not in ai and a not in integ]
        out: list[tuple[AgentRole, list[AcceptanceCriterion]]] = []
        if ai:
            out.append((AgentRole.AI_ENGINEER, ai))
        if integ:
            out.append((AgentRole.INTEGRATION, integ))
        return [*out, *(builder_split(rest, tier) if rest else [])]
    if not acs or not at_least(tier, RiskTier.T2):
        return [(AgentRole.DEVELOPER, acs)]
    ui = [a for a in acs if _is_ui(a)]
    server = [a for a in acs if _is_server(a)]
    if ui and server:
        return [(AgentRole.FRONTEND, ui), (AgentRole.BACKEND, [a for a in acs if a not in ui or _is_server(a)])]
    if ui and len(ui) == len(acs):
        return [(AgentRole.FRONTEND, acs)]
    if server and not ui:
        return [(AgentRole.BACKEND, acs)]
    return [(AgentRole.DEVELOPER, acs)]


#: Layer suffix of a split slice's ownership (src/<slice>/ui/** vs src/<slice>/server/**) and task id suffix.
_LAYER = {AgentRole.FRONTEND: ("ui", "fe"), AgentRole.BACKEND: ("server", "be"), AgentRole.DEVELOPER: ("", "dev"),
          AgentRole.AI_ENGINEER: ("ai", "ai"), AgentRole.INTEGRATION: ("integrations", "int")}
MIGRATION_PATHS = ["migrations/**", "db/migrations/**"]
#: Consensus note of plans with a data-model task: the design review checks migration safety (migration-safety skill).
MIGRATION_SAFETY_NOTE = ("migration-safety: the data model (T-data) flags every migration that is not backward "
                         "compatible with rollback steps; the design review checks them and backend builders must "
                         "implement the rollback")


#: File paths named in requirement text ("Create hello.py at the repo root", "update src/app/main.ts"): explicit
#: extensions only, so prose like "e.g." or "Hello, MSN." never matches.
NAMED_PATH = re.compile(r"(?<![\w@/:])((?:[\w.-]+/)*[\w-]+\.(?:py|pyi|js|mjs|cjs|ts|tsx|jsx|json|md|txt|toml|ya?ml|html?|css|"
                        r"scss|sql|sh|go|rs|java|kt|rb|php|cs|ini|cfg|env|lock|xml|vue|svelte))\b")
#: Project files a greenfield implementation needs (manifests, configs, the checks manifest, docs). Owned by the
#: first builder of the plan so later slices do not race on them.
PROJECT_ROOT_FILES = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "tsconfig.json",
                      "tsconfig.app.json", "tsconfig.node.json", "pyproject.toml", "requirements.txt", "requirements-dev.txt", "setup.cfg",
                      "pytest.ini", "README.md", ".gitignore", ".env.example", ".eslintrc.json", "eslint.config.js",
                      "eslint.config.mjs", "vite.config.ts", "vite.config.js", "index.html", ".msn/**"]


def qa_after_builders(plan: WorkPlan) -> WorkPlan:
    """Greenfield builds: a QA task tests code that does not exist yet unless it runs AFTER the developer task(s) of its
    acceptance criteria — run in parallel against an empty repository, QA agents stalled (no files to test, breaker
    "workspace unchanged for 8 turns"). Adds dev → qa dependencies; never creates a cycle (skipped if dev depends on qa)."""
    tasks = [t.model_copy(deep=True) for t in plan.tasks]
    devs = [t for t in tasks if t.role is AgentRole.DEVELOPER]
    probe = WorkPlan(tasks=tasks, risk_tier=plan.risk_tier)
    for qa in (t for t in tasks if t.role is AgentRole.QA):
        refs = set(qa.acceptance_refs)
        for dev in devs:
            if dev.id in qa.depends_on or (refs and not refs & set(dev.acceptance_refs)):
                continue
            if qa.id in probe.ancestors(dev.id):
                continue
            qa.depends_on = [*qa.depends_on, dev.id]
    return WorkPlan(tasks=tasks, risk_tier=plan.risk_tier)


def named_paths(text: str) -> list[str]:
    out: list[str] = []
    for m in NAMED_PATH.finditer(text):
        path = m.group(1).lstrip("./")
        if path and path not in out:
            out.append(path)
    return out


#: Words of a documentation deliverable (an AC about a document, not about software behaviour).
DOC_WORDS = re.compile(r"\b(documents?|documentation|markdown|readme|runbook|guide|handbook|adr|decision record|"
                       r"design record|specification|notes|write-?up|docs?)\b|\.mdx?\b|\bdocs/", re.IGNORECASE)
#: A spec that rules code out ("No production code, tests, src or tests paths", "writes Markdown only").
NO_CODE = re.compile(r"\bno (?:production |application |new )?code\b|\bno src\b|\bmarkdown only\b|"
                     r"\bdocumentation only\b|\bdocs only\b|\bcreates no src\b", re.IGNORECASE)
DOC_EXTENSIONS = (".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc")
DOCS_SLICE_SUFFIX = "docs"


def documentation_only(spec: SpecDraft) -> bool:
    """A work item whose deliverable is documents, not software: every file the requirement names is a document, and
    the spec rules code out (non-goals / constraints / an AC: "no production code", "Markdown only") or every AC is
    about a document. Such a plan has no interface contract, data model, UI design or threat model to produce and no
    code to build: docs-role tasks write the documents under docs/ (before, the builders were developers owning
    src/<slice>/** "with unit tests", so the documents could never be written — 2026-12-03)."""
    acs = spec.acceptance
    if not acs:
        return False
    text = " ".join([spec.goal, *(f"{a.statement} {a.then}" for a in acs)])
    if any(not p.lower().endswith(DOC_EXTENSIONS) for p in named_paths(text)):
        return False
    if any(NO_CODE.search(x) for x in [*spec.non_goals, *spec.constraints, *(a.statement for a in acs)]):
        return True
    return bool(DOC_WORDS.search(spec.goal)) and all(DOC_WORDS.search(f"{a.statement} {a.then}") for a in acs)


def docs_plan(spec: SpecDraft, tier: RiskTier, work_item_id: str) -> WorkPlan:
    """The plan of a documentation-only work item: one docs task per slice of ACs, each owning docs/** (+ any named
    document outside docs/), run one after another (they share docs/**); a review at T2+; the independent verifier."""
    del work_item_id
    acs = spec.acceptance
    all_ac = [a.ac_id for a in acs]
    groups = [acs[i:i + SLICE_SIZE] for i in range(0, len(acs), SLICE_SIZE)]
    named = [p for p in named_paths(" ".join([spec.goal, *(f"{a.statement} {a.then}" for a in acs)]))
             if not p.startswith("docs/")]
    tasks: list[PlannedTask] = []
    used: set[str] = set()
    prev: list[str] = []
    for i, g in enumerate(groups, start=1):
        s = slug(g[0].statement)
        s = s if s not in used else f"{s}-{i}"
        used.add(s)
        refs = [a.ac_id for a in g]
        tid = f"T-{i:02d}-{DOCS_SLICE_SUFFIX}"
        tasks.append(PlannedTask(id=tid, role=AgentRole.DOCS, side_effect_class=SideEffect.SE1,
                                 title=f"Write the documents for '{s}' ({', '.join(refs)}) as Markdown under docs/",
                                 acceptance_refs=refs, ownership_paths=list(dict.fromkeys(["docs/**", *named])),
                                 depends_on=list(prev), budget=tier_budget(tier, AgentRole.DOCS)))
        prev = [tid]
    writers = [t.id for t in tasks]
    if at_least(tier, RiskTier.T2):
        tasks.append(PlannedTask(id="T-review", role=AgentRole.REVIEWER, side_effect_class=SideEffect.SE0,
                                 title="Review the documents against the spec and the source artefacts",
                                 depends_on=writers, acceptance_refs=all_ac, budget=tier_budget(tier, AgentRole.REVIEWER)))
    return with_verifier(WorkPlan(tasks=tasks, risk_tier=tier))


def rule_plan(spec: SpecDraft, tier: RiskTier, work_item_id: str, touched_paths: Sequence[str] = ()) -> WorkPlan:
    if documentation_only(spec):
        return docs_plan(spec, tier, work_item_id)
    acs = spec.acceptance
    groups = [acs[i:i + SLICE_SIZE] for i in range(0, len(acs), SLICE_SIZE)]
    contract_first = needs_contract_first(spec, tier, len(groups))
    tasks: list[PlannedTask] = []
    gate: list[str] = []
    all_ac = [a.ac_id for a in acs]
    if contract_first:
        tasks.append(PlannedTask(id="T-contract", role=AgentRole.ARCHITECT, side_effect_class=SideEffect.SE0,
                                 title="Define the interface contract (API/schema/events) for the change",
                                 acceptance_refs=all_ac, output_contract=f"contract://{work_item_id}/interface",
                                 budget=tier_budget(tier, AgentRole.ARCHITECT)))
        gate.append("T-contract")
    if needs_threat_model(tier):
        tasks.append(PlannedTask(id="T-threat", role=AgentRole.SECURITY, side_effect_class=SideEffect.SE0,
                                 title="Threat model (STRIDE) of the changed trust boundaries",
                                 depends_on=list(gate), acceptance_refs=all_ac,
                                 budget=tier_budget(tier, AgentRole.SECURITY)))
        gate.append("T-threat")
    data = data_model_task(spec, tier, work_item_id, ["T-contract"] if contract_first else [])
    if data is not None:
        tasks.append(data)
        gate.append(data.id)
    design = ui_design_task(spec, tier, work_item_id, ["T-contract"] if contract_first else [])
    if design is not None:
        tasks.append(design)
        gate.append(design.id)
    gate_tasks = {t.id: t for t in tasks}
    builders: list[str] = []
    impl: list[str] = []
    used_slugs: set[str] = set()
    migrations_owned = False
    for i, g in enumerate(groups, start=1):
        named = named_paths(" ".join(f"{a.statement} {a.then}" for a in g))
        s = slug(named[0].rsplit("/", 1)[-1].rsplit(".", 1)[0]) if named else slug(g[0].statement)
        s = s if s not in used_slugs else f"{s}-{i}"
        used_slugs.add(s)
        refs = [a.ac_id for a in g]
        split = builder_split(g, tier)
        slice_impl: list[str] = []
        for role, part in split:
            layer, suffix = _LAYER[role]
            layer = layer or "core"  # the generalist part of a slice split with a domain specialist
            base = f"src/{s}/{layer}" if len(split) > 1 else f"src/{s}"
            tests = f"tests/unit/{s}/{layer}" if len(split) > 1 else f"tests/unit/{s}"
            part_named = named_paths(" ".join(f"{a.statement} {a.then}" for a in part)) if len(split) > 1 else named
            owned = [f"{base}/**", f"{tests}/**", *part_named, *(PROJECT_ROOT_FILES if not impl else [])]
            if role is AgentRole.BACKEND and data is not None and not migrations_owned and any(
                    DATA_WORDS.search(a.statement) for a in part):
                owned += MIGRATION_PATHS  # one backend task owns the schema migrations (no concurrent migration edits)
                migrations_owned = True
            task_id = f"T-{i:02d}-{suffix}"
            part_refs = [a.ac_id for a in part]
            what = {AgentRole.FRONTEND: "UI layer", AgentRole.BACKEND: "API/data/logic layer",
                    AgentRole.AI_ENGINEER: "LLM/RAG/agent part", AgentRole.INTEGRATION: "third-party integration"}.get(role)
            task = PlannedTask(id=task_id, role=role, side_effect_class=SideEffect.SE1,
                               title=(f"Implement the {what} of slice '{s}' ({', '.join(part_refs)}) with unit tests" if what
                                      else f"Implement slice '{s}' ({', '.join(part_refs)}) end-to-end with unit tests"),
                               acceptance_refs=part_refs, ownership_paths=list(dict.fromkeys(owned)),
                               budget=tier_budget(tier, role))
            # later slices build on the project scaffold (manifests, configs) the first one creates (greenfield without a contract)
            scaffold = [impl[0]] if impl and i > 1 and not touched_paths and not contract_first else []
            task.depends_on = [*(d for d in gate if gates_builder(gate_tasks[d], task)), *scaffold]
            tasks.append(task)
            impl.append(task_id)
            slice_impl.append(task_id)
            builders.append(task_id)
        if at_least(tier, RiskTier.T2):
            qa_id = f"T-{i:02d}-qa"
            # contract-first lets QA write reproduction tests against the contract in parallel with the builders
            tasks.append(PlannedTask(id=qa_id, role=AgentRole.QA, side_effect_class=SideEffect.SE1,
                                     title=f"Reproduce {', '.join(refs)} with integration/API tests",
                                     depends_on=list(gate) if contract_first else list(slice_impl), acceptance_refs=refs,
                                     ownership_paths=[f"tests/integration/{s}/**"],
                                     budget=tier_budget(tier, AgentRole.QA)))
            builders.append(qa_id)
    if at_least(tier, RiskTier.T2) and any(API_WORDS.search(a.statement) for a in acs):
        tasks.append(PlannedTask(id="T-docs", role=AgentRole.DOCS, side_effect_class=SideEffect.SE1,
                                 title="Update API/user documentation for the changed behaviour",
                                 depends_on=list(impl), acceptance_refs=all_ac,
                                 ownership_paths=["docs/**"], budget=tier_budget(tier, AgentRole.DOCS)))
    if at_least(tier, RiskTier.T3):
        tasks.append(PlannedTask(id="T-secreview", role=AgentRole.SECURITY, side_effect_class=SideEffect.SE0,
                                 title="Security review of the combined diff", depends_on=list(builders),
                                 acceptance_refs=all_ac, budget=tier_budget(tier, AgentRole.SECURITY)))
    if at_least(tier, RiskTier.T2):
        tasks.append(PlannedTask(id="T-review", role=AgentRole.REVIEWER, side_effect_class=SideEffect.SE0,
                                 title="Code review against the spec and architecture rules",
                                 depends_on=list(builders), acceptance_refs=all_ac,
                                 budget=tier_budget(tier, AgentRole.REVIEWER)))
    plan = with_devops(WorkPlan(tasks=tasks, risk_tier=tier), spec, tier, touched_paths)
    plan = with_teams(plan, spec, tier, work_item_id)
    return with_verifier(plan)


# ------------------------------------------------------------------ quality specialists + team supervisors
TEST_PLAN_ID = "T-test-plan"
COMPLIANCE_ID = "T-compliance"


def with_test_plan(plan: WorkPlan, spec: SpecDraft, tier: RiskTier, work_item_id: str) -> WorkPlan:
    """Every plan gets a test planner (test-plan@1: scenarios per AC incl. negative / edge / e2e, performance when an
    NFR names a target; test data; environments) — the test-case deliverable of every work item. With QA automation
    tasks (T2+) it runs after the design gates and after the builders that publish an api-spec@1 (so it plans against
    the API actually built); every QA task depends on it and receives it as an upstream artifact. Without QA tasks
    (T0/T1: the builder writes the tests) it runs after the design gates over every AC and gates nothing. Idempotent."""
    if any(t.role is AgentRole.TEST_PLANNER for t in plan.tasks) or not spec.acceptance:
        return plan
    tasks = [t.model_copy(deep=True) for t in plan.tasks]
    qa = [t for t in tasks if t.role is AgentRole.QA]
    if not qa:
        perf = bool(PERF_WORDS.search(" ".join([*spec.constraints, *(r.text for r in spec.requirements
                                                                      if r.id.startswith("NFR"))])))
        tp = PlannedTask(id=TEST_PLAN_ID, role=AgentRole.TEST_PLANNER, side_effect_class=SideEffect.SE0,
                         title=("Test plan: scenarios per acceptance criterion (positive, negative/edge"
                                + (", performance" if perf else "") + "), test data and environments"),
                         depends_on=[t.id for t in tasks if is_design_gate(t) or t.id == "T-threat"],
                         acceptance_refs=[a.ac_id for a in spec.acceptance],
                         output_contract=f"test-plan://{work_item_id}/plan", budget=tier_budget(tier, AgentRole.TEST_PLANNER))
        if any(t.id == TEST_PLAN_ID for t in tasks):
            return plan
        return WorkPlan(tasks=[*tasks, tp], risk_tier=tier)
    by_ac = {a.ac_id: a for a in spec.acceptance}
    api_builders = [t.id for t in tasks if t.role in API_SPEC_ROLES
                    and any(is_api(by_ac[r]) for r in t.acceptance_refs if r in by_ac)]
    qa_ids = {t.id for t in qa}
    cur = WorkPlan(tasks=tasks, risk_tier=tier)
    # never depend on something downstream of a QA task (cycle) — a builder serialised behind QA keeps its order
    api_builders = [b for b in api_builders if not (cur.ancestors(b) & qa_ids)]
    deps = [*(t.id for t in tasks if is_design_gate(t) or t.id == "T-threat"), *api_builders]
    perf = bool(PERF_WORDS.search(" ".join([*spec.constraints, *(r.text for r in spec.requirements
                                                                  if r.id.startswith("NFR"))])))
    title = ("Test plan: scenarios per acceptance criterion (positive, negative/edge, e2e"
             + (", performance" if perf else "") + "), test data and environments")
    tp = PlannedTask(id=TEST_PLAN_ID, role=AgentRole.TEST_PLANNER, side_effect_class=SideEffect.SE0, title=title,
                     depends_on=list(dict.fromkeys(deps)),
                     acceptance_refs=list(dict.fromkeys(r for t in qa for r in t.acceptance_refs)),
                     output_contract=f"test-plan://{work_item_id}/plan", budget=tier_budget(tier, AgentRole.TEST_PLANNER))
    for t in qa:
        t.depends_on = list(dict.fromkeys([*t.depends_on, TEST_PLAN_ID]))
    at = next(i for i, t in enumerate(tasks) if t.role is AgentRole.QA)
    return WorkPlan(tasks=[*tasks[:at], tp, *tasks[at:]], risk_tier=tier)


def compliance_acceptance(spec: SpecDraft) -> tuple[list[str], bool]:
    """(ACs that mention personal data / consent / retention / permissions / audit, whether any AC or NFR does)."""
    refs = [a.ac_id for a in spec.acceptance if COMPLIANCE_WORDS.search(f"{a.statement} {a.then}")]
    nfr = [*spec.constraints, *spec.rules, *(r.text for r in spec.requirements if r.id.startswith("NFR"))]
    return refs, bool(refs) or any(COMPLIANCE_WORDS.search(x) for x in nfr)


def with_compliance(plan: WorkPlan, spec: SpecDraft, tier: RiskTier) -> WorkPlan:
    """T2+ changes whose ACs/NFRs touch personal data, consent, retention, permissions or audit get a read-only
    compliance review of the combined change (compliance-review@1) — a review-gate input like the security review.
    Idempotent."""
    if not at_least(tier, RiskTier.T2) or any(t.role is AgentRole.COMPLIANCE for t in plan.tasks):
        return plan
    refs, hit = compliance_acceptance(spec)
    if not hit:
        return plan
    deps = [t.id for t in plan.tasks if t.role in BUILDER_ROLES]
    task = PlannedTask(id=COMPLIANCE_ID, role=AgentRole.COMPLIANCE, side_effect_class=SideEffect.SE0,
                       title="Compliance review: privacy / PII / GDPR, consent, retention, access control and audit",
                       depends_on=deps, acceptance_refs=refs or [a.ac_id for a in spec.acceptance],
                       budget=tier_budget(tier, AgentRole.COMPLIANCE))
    return WorkPlan(tasks=[*plan.tasks, task], risk_tier=plan.risk_tier)


def supervised_members(plan: WorkPlan, team: Team) -> list[str]:
    """Member tasks a supervisor of `team` reviews: the team's tasks, minus the independent gates (reviewer, verifier,
    release) and minus any member that other work depends on BEFORE a later member (e.g. the threat model gates the
    builders that the security review then reviews): the supervisor runs after all its members, so it can only stand
    between them and their dependants when none of those dependants is upstream of another member."""
    mem = [t.id for t in plan.tasks if ROLE_TEAM.get(t.role) is team and t.role not in UNSUPERVISED_ROLES]
    while True:
        upstream = set().union(*(plan.ancestors(m) for m in mem)) if mem else set()
        drop = {m for m in mem for t in plan.tasks
                if t.id not in mem and m in t.depends_on and t.id in upstream}
        if not drop:
            return mem
        mem = [m for m in mem if m not in drop]


def _needs_supervisor(plan: WorkPlan, team: Team, mem: Sequence[str]) -> bool:
    if len(mem) >= 2:
        return True
    roles = {plan.task(m).role for m in mem}
    # development always when the slice is split into frontend + backend / data model
    return team is Team.DEVELOPMENT and AgentRole.FRONTEND in roles and (
        AgentRole.BACKEND in roles or any(t.role is AgentRole.DATABASE for t in plan.tasks))


_TEAM_FOCUS = {
    Team.DEVELOPMENT: "frontend calls match the backend API (api-spec@1), backend matches the data model and UI spec",
    Team.QA: "tests cover the test plan and every acceptance criterion",
    Team.SECURITY: "security and compliance findings are consistent and remediated",
}


def with_supervisors(plan: WorkPlan, tier: RiskTier) -> WorkPlan:
    """Team supervisors (T2+): for every team with ≥2 supervised member tasks (always for development when frontend
    and backend/data are split) a read-only `T-sup-<team>` task (team-review@1) depending on the members. Tasks of
    other teams that depended on a member wait for the supervisor — for development INSTEAD of each builder (QA,
    review, docs, … consume the reviewed result), for the other teams in addition. Idempotent."""
    if not at_least(tier, RiskTier.T2) or any(t.role is AgentRole.SUPERVISOR for t in plan.tasks):
        return plan
    tasks = [t.model_copy(deep=True) for t in plan.tasks]
    for team in (Team.ARCHITECTURE, Team.DESIGN, Team.DEVELOPMENT, Team.QA, Team.SECURITY, Team.DEVOPS,
                 Team.KNOWLEDGE, Team.PRODUCT):
        cur = WorkPlan(tasks=tasks, risk_tier=tier)
        mem = supervised_members(cur, team)
        if not mem or not _needs_supervisor(cur, team, mem):
            continue
        if all(is_design_gate(cur.task(m)) for m in mem):
            # design gates (contract, data model, UI spec) already get a human design review (wil-design-review)
            # before builders start; a supervisor behind them would also serialise the layer gates (the frontend
            # would wait for the data model)
            continue
        sid = supervisor_id(team)
        focus = _TEAM_FOCUS.get(team, "the members' results are consistent with each other and the spec")
        sup = PlannedTask(id=sid, role=AgentRole.SUPERVISOR, side_effect_class=SideEffect.SE0,
                          title=f"{team.value.capitalize()} team supervisor: review {', '.join(mem)} together ({focus})",
                          depends_on=list(mem),
                          acceptance_refs=list(dict.fromkeys(r for t in tasks if t.id in mem for r in t.acceptance_refs)),
                          budget=tier_budget(tier, AgentRole.SUPERVISOR))
        for t in tasks:
            if t.id in mem or not set(mem) & set(t.depends_on):
                continue
            if team is Team.DEVELOPMENT:
                t.depends_on = list(dict.fromkeys([*(d for d in t.depends_on if d not in mem), sid]))
            else:
                t.depends_on = list(dict.fromkeys([*t.depends_on, sid]))
        at = max(i for i, t in enumerate(tasks) if t.id in mem) + 1
        tasks = [*tasks[:at], sup, *tasks[at:]]
    return verifier_waits(WorkPlan(tasks=tasks, risk_tier=tier))


def verifier_waits(plan: WorkPlan) -> WorkPlan:
    """The verifier waits for every other sink (tasks added after it — test plan, compliance, supervisors)."""
    vs = [t for t in plan.tasks if t.role is AgentRole.VERIFIER]
    if not vs:
        return plan
    tasks = [t.model_copy(deep=True) for t in plan.tasks]
    # sinks among the non-verifier tasks (no WorkPlan here: a task depending on the verifier would fail its validation)
    others = [t for t in tasks if t.role is not AgentRole.VERIFIER]
    needed = {d for t in others for d in t.depends_on}
    sinks = [t.id for t in others if t.id not in needed]
    for v in (t for t in tasks if t.role is AgentRole.VERIFIER):
        anc = WorkPlan(tasks=tasks, risk_tier=plan.risk_tier).ancestors(v.id)
        # tasks downstream of the verifier (e.g. a model plan's release task) must not become its dependencies: cycle
        down: set[str] = set()
        frontier = {v.id}
        while frontier:
            frontier = {t.id for t in tasks if t.id not in down and any(d in frontier for d in t.depends_on)}
            down |= frontier
        v.depends_on = list(dict.fromkeys([*v.depends_on, *(s for s in sinks if s not in anc and s not in down)]))
    return WorkPlan(tasks=tasks, risk_tier=plan.risk_tier)


def with_teams(plan: WorkPlan, spec: SpecDraft, tier: RiskTier, work_item_id: str) -> WorkPlan:
    """Test planner, compliance review and team supervisors (in that order: supervisors count the new members). The
    task list is returned in (stable) topological order."""
    out = with_supervisors(with_compliance(with_test_plan(plan, spec, tier, work_item_id), spec, tier), tier)
    if out is plan:
        return plan
    out = verifier_waits(out)  # a model plan's verifier also waits for the added tasks (any tier)
    by_id = {t.id: t for t in out.tasks}
    return out.model_copy(update={"tasks": [by_id[i] for i in out.topological_order()]})


# ------------------------------------------------------------------ DevOps scheduling (infra changes)
INFRA_PATH = re.compile(r"(^|/)Dockerfile[^/]*$|(^|/)(deploy|deployment|helm|charts|terraform|infra|k8s|kubernetes)(/|$)"
                        r"|\.tf$|(^|/)\.github/workflows/|docker-compose[^/]*\.ya?ml$|(^|/)compose\.ya?ml$", re.IGNORECASE)
INFRA_TEXT = re.compile(r"\b(dockerfile|docker[- ]compose|helm(?:\s+chart)?|terraform|kubernetes|k8s manifests?|"
                        r"github actions|ci (?:pipeline|workflow)|\.github/workflows|deploy(?:ment)? (?:config|manifests?|"
                        r"pipeline|scripts?))\b", re.IGNORECASE)
DEVOPS_ID = "T-devops"
_DEFAULT_INFRA_GLOBS: tuple[tuple[str, str], ...] = (
    # no leading "**" globs: ownership_conflict treats an empty prefix as "everything" (would serialise all writers)
    ("dockerfile", "Dockerfile"), ("compose", "docker-compose.yml"), ("helm", "deploy/helm/**"),
    ("terraform", "deploy/terraform/**"), ("kubernetes", "deploy/k8s/**"), ("k8s", "deploy/k8s/**"),
    ("github actions", ".github/workflows/**"), ("ci pipeline", ".github/workflows/**"),
    ("ci workflow", ".github/workflows/**"), (".github/workflows", ".github/workflows/**"), ("deploy", "deploy/**"),
)


def infra_paths(touched_paths: Sequence[str]) -> list[str]:
    return [p for p in touched_paths if INFRA_PATH.search(p.replace("\\", "/").removeprefix("./"))]


def _infra_ownership(paths: Sequence[str], text: str) -> list[str]:
    if paths:
        out = []
        for p in paths:
            p = p.replace("\\", "/").removeprefix("./")
            out.append(p if "/" not in p or re.search(r"\.[A-Za-z0-9]+$", p) else f"{p.rstrip('/')}/**")
        return list(dict.fromkeys(out))
    low = text.lower()
    globs = [g for key, g in _DEFAULT_INFRA_GLOBS if key in low]
    return list(dict.fromkeys(globs)) or ["deploy/**"]


def with_devops(plan: WorkPlan, spec: SpecDraft, tier: RiskTier, touched_paths: Sequence[str] = ()) -> WorkPlan:
    """Schedule a DevOps task when the change touches infrastructure (Dockerfile, deploy/, helm, terraform,
    .github/workflows, compose) — by touched paths or explicit mentions in the spec — so the DevOps role (and its
    sandbox/capabilities) does that part instead of a developer. Idempotent (no-op when a DevOps task exists)."""
    if any(t.role is AgentRole.DEVOPS for t in plan.tasks):
        return plan
    infra = infra_paths(touched_paths)
    text = "\n".join([spec.goal, *spec.constraints, *spec.rules, *(a.statement for a in spec.acceptance)])
    if not infra and not INFRA_TEXT.search(text):
        return plan
    all_ac = [a.ac_id for a in spec.acceptance]
    refs = [a.ac_id for a in spec.acceptance if INFRA_TEXT.search(a.statement)] or all_ac
    gate = [t.id for t in plan.tasks if is_design_gate(t) or t.id == "T-threat"]
    task = PlannedTask(id=DEVOPS_ID, role=AgentRole.DEVOPS, side_effect_class=SideEffect.SE1,
                       title="Update infrastructure / CI / deployment configuration for the change"
                             + (f" ({', '.join(infra[:5])})" if infra else ""),
                       depends_on=gate, acceptance_refs=refs, ownership_paths=_infra_ownership(infra, text),
                       budget=tier_budget(tier, AgentRole.DEVOPS))
    tasks = [*plan.tasks, task]
    # reviewers / security review of the combined diff must also wait for the infra change
    for t in tasks:
        if t.id in ("T-review", "T-secreview"):
            t.depends_on = list(dict.fromkeys([*t.depends_on, DEVOPS_ID]))
    return WorkPlan(tasks=tasks, risk_tier=plan.risk_tier)


# ------------------------------------------------------------------ priority / critical path
PRIORITY_NOTE = "priority="
CRITICAL_PATH_NOTE = "critical_path="


def prioritize(plan: WorkPlan) -> WorkPlan:
    """Longest-path (critical path) ordering hints. Weight of a task = its wall-clock budget (≥1); a task's rank is
    the heaviest path from it to any sink. Priority 1 = start first; ties keep topological order. Tasks on the
    heaviest chain are flagged `on_critical_path`. The DAG and dependencies are unchanged."""
    order = plan.topological_order()
    by_id = {t.id: t for t in plan.tasks}
    children: dict[str, list[str]] = {t.id: [] for t in plan.tasks}
    for t in plan.tasks:
        for d in set(t.depends_on):
            children[d].append(t.id)
    weight = {t.id: max(1, t.budget.wall_clock_sec) for t in plan.tasks}
    rest: dict[str, int] = {}
    nxt: dict[str, str | None] = {}
    for tid in reversed(order):
        best = max(children[tid], key=lambda c: (rest[c], -order.index(c)), default=None)
        rest[tid] = weight[tid] + (rest[best] if best else 0)
        nxt[tid] = best
    pos = {tid: i for i, tid in enumerate(order)}
    ranked = sorted(order, key=lambda tid: (-rest[tid], pos[tid]))
    roots = [tid for tid in order if not by_id[tid].depends_on]
    path: list[str] = []
    cur = max(roots, key=lambda r: (rest[r], -pos[r])) if roots else None
    while cur is not None:
        path.append(cur)
        cur = nxt[cur]
    crit = set(path)
    tasks = [t.model_copy(update={"priority": ranked.index(t.id) + 1, "on_critical_path": t.id in crit})
             for t in plan.tasks]
    return plan.model_copy(update={"tasks": tasks})


def ordering_notes(plan: WorkPlan) -> list[str]:
    """`priority=T-contract:1,T-01-dev:2,…` and `critical_path=T-contract>T-01-dev>T-verify` (free-form notes; the
    proto PlannedTask has no ordering field)."""
    ranked = sorted((t for t in plan.tasks if t.priority), key=lambda t: t.priority)
    if not ranked:
        return []
    crit = [tid for tid in plan.topological_order() if plan.task(tid).on_critical_path]
    return [PRIORITY_NOTE + ",".join(f"{t.id}:{t.priority}" for t in ranked), CRITICAL_PATH_NOTE + ">".join(crit)]


def apply_ordering_notes(plan: WorkPlan, notes: Sequence[str]) -> WorkPlan:
    """Inverse of `ordering_notes` (plan_from_pb). Unknown ids / malformed notes are ignored."""
    prio: dict[str, int] = {}
    crit: set[str] = set()
    for n in notes:
        if n.startswith(PRIORITY_NOTE):
            for part in n[len(PRIORITY_NOTE):].split(","):
                tid, _, p = part.rpartition(":")
                if tid and p.isdigit():
                    prio[tid] = int(p)
        elif n.startswith(CRITICAL_PATH_NOTE):
            crit = {x for x in n[len(CRITICAL_PATH_NOTE):].split(">") if x}
    if not prio and not crit:
        return plan
    tasks = [t.model_copy(update={"priority": prio.get(t.id, t.priority), "on_critical_path": t.id in crit})
             for t in plan.tasks]
    return plan.model_copy(update={"tasks": tasks})


VERIFY_ID = "T-verify"


def with_verifier(plan: WorkPlan) -> WorkPlan:
    """Every plan ends with an independent, read-only verifier task depending on all other sinks (docs/03 §9.5).
    The FeatureGraph runs it on a different vendor than the builders for T2+."""
    if any(t.role is AgentRole.VERIFIER for t in plan.tasks):
        return plan
    acs = list(dict.fromkeys(r for t in plan.tasks for r in t.acceptance_refs))
    verifier = PlannedTask(id=VERIFY_ID, role=AgentRole.VERIFIER, side_effect_class=SideEffect.SE0,
                           title="Independently verify every acceptance criterion against evidence (read-only)",
                           depends_on=plan.sinks(), acceptance_refs=acs,
                           budget=tier_budget(plan.risk_tier, AgentRole.VERIFIER))
    return WorkPlan(tasks=[*plan.tasks, verifier], risk_tier=plan.risk_tier)


# ------------------------------------------------------------------ critique / repair
def _prefix(glob: str) -> str:
    cut = min([i for i in (glob.find("*"), glob.find("?"), glob.find("[")) if i >= 0], default=len(glob))
    return glob[:cut].rstrip("/")


def ownership_conflict(a: Sequence[str], b: Sequence[str]) -> bool:
    for x in a:
        for y in b:
            px, py = _prefix(x), _prefix(y)
            if px == py or px.startswith(py + "/") or py.startswith(px + "/") or not px or not py:
                return True
    return False


def architect_review(plan: WorkPlan, tier: RiskTier) -> list[str]:
    out: list[str] = []
    contracts = [t for t in plan.tasks if t.output_contract]
    if at_least(tier, RiskTier.T3) and not any(is_design_gate(c) for c in contracts):
        out.append("T3+ plans must be contract-first")
    for c in contracts:
        for t in plan.tasks:
            if t.role in BUILDER_ROLES and gates_builder(c, t) and c.id not in plan.ancestors(t.id):
                out.append(f"{t.id} does not wait for contract {c.id}")
    if TIER_PROFILES[tier].requires_threat_model and not any(
            t.role is AgentRole.SECURITY and not any(plan.task(d).role in BUILDER_ROLES for d in plan.ancestors(t.id))
            for t in plan.tasks):
        out.append(f"{tier.value} requires a threat model before implementation")
    return out


def critique(plan: WorkPlan, ac_ids: Sequence[str], tier: RiskTier) -> list[str]:
    out: list[str] = []
    covered = {r for t in plan.tasks if t.role in BUILDER_ROLES for r in t.acceptance_refs}
    for ac in ac_ids:
        if ac not in covered:
            out.append(f"{ac} is not covered by any implementation task")
    known = set(ac_ids)
    for t in plan.tasks:
        unknown = [r for r in t.acceptance_refs if r not in known]
        if unknown:
            out.append(f"{t.id} references unknown acceptance criteria {unknown}")
        if t.role in BUILDER_ROLES and not t.ownership_paths:
            out.append(f"{t.id} has no ownership paths")
        if t.role in READ_ONLY_ROLES and at_least(t.side_effect_class, SideEffect.SE1):
            out.append(f"{t.id} ({t.role.value}) is read-only but declares {t.side_effect_class.value}")
        if at_least(t.side_effect_class, SideEffect.SE3) and t.role is not AgentRole.RELEASE:
            out.append(f"{t.id} has side effect {t.side_effect_class.value}; only release tasks behind approval may")
        if t.budget.tokens <= 0 or t.budget.wall_clock_sec <= 0:
            out.append(f"{t.id} has no budget")
    writers = [t for t in plan.tasks if t.ownership_paths]
    for i, a in enumerate(writers):
        for b in writers[i + 1:]:
            if not plan.ordered(a.id, b.id) and ownership_conflict(a.ownership_paths, b.ownership_paths):
                out.append(f"{a.id} and {b.id} may edit the same files concurrently")
    verifiers = [t for t in plan.tasks if t.role is AgentRole.VERIFIER]
    if not verifiers:
        out.append("plan has no independent verifier task")
    for v in verifiers:
        missing = [b.id for b in plan.tasks if b.role in BUILDER_ROLES and b.id not in plan.ancestors(v.id)]
        if missing:
            out.append(f"verifier {v.id} does not wait for {missing}")
    return [*architect_review(plan, tier), *out]


def repair(plan: WorkPlan, findings: Sequence[str], ac_ids: Sequence[str], tier: RiskTier,
           work_item_id: str) -> WorkPlan:
    """Planner revision: deterministic fixes for critic/architect findings."""
    tasks = [t.model_copy(deep=True) for t in plan.tasks]
    by_id = {t.id: t for t in tasks}
    devs = [t for t in tasks if t.role in IMPL_ROLES]
    covered = {r for t in tasks if t.role in BUILDER_ROLES for r in t.acceptance_refs}
    missing = [ac for ac in ac_ids if ac not in covered]
    if missing:
        if devs:
            devs[-1].acceptance_refs = [*devs[-1].acceptance_refs, *missing]
        else:
            t = PlannedTask(id="T-impl", role=AgentRole.DEVELOPER, title="Implement the change", acceptance_refs=missing,
                            ownership_paths=["src/**", "tests/**"], budget=tier_budget(tier, AgentRole.DEVELOPER))
            tasks.append(t)
            by_id[t.id] = t
    for t in tasks:
        t.acceptance_refs = [r for r in t.acceptance_refs if r in set(ac_ids)]
        if t.role in BUILDER_ROLES and not t.ownership_paths:
            t.ownership_paths = [f"src/{slug(t.title)}/**"]
        if t.role in READ_ONLY_ROLES and at_least(t.side_effect_class, SideEffect.SE1):
            t.side_effect_class = SideEffect.SE0
        if t.budget.tokens <= 0 or t.budget.wall_clock_sec <= 0:
            t.budget = tier_budget(tier, t.role)
    # the interface contract is the architect's; a data model / UI spec gate (with_data / with_design) is not one
    contract = next((t for t in tasks if t.output_contract and t.role is AgentRole.ARCHITECT), None)
    if contract is None and (at_least(tier, RiskTier.T3) or (not any(is_design_gate(t) for t in tasks)
                                                            and any("contract" in f for f in findings))):
        contract = PlannedTask(id="T-contract", role=AgentRole.ARCHITECT, side_effect_class=SideEffect.SE0,
                               title="Define the interface contract (API/schema/events) for the change",
                               acceptance_refs=list(ac_ids), output_contract=f"contract://{work_item_id}/interface",
                               budget=tier_budget(tier, AgentRole.ARCHITECT))
        tasks.insert(0, contract)
        by_id[contract.id] = contract
        for t in tasks:  # the data model and the UI spec are designed against the interface contract
            if t.role in (AgentRole.DATABASE, AgentRole.DESIGNER) and contract.id not in t.depends_on:
                t.depends_on.append(contract.id)
    contract = contract or next((t for t in tasks if is_design_gate(t)), None)
    if TIER_PROFILES[tier].requires_threat_model and not any(t.role is AgentRole.SECURITY for t in tasks
                                                             if not any(by_id[d].role in BUILDER_ROLES
                                                                        for d in t.depends_on)):
        threat = PlannedTask(id="T-threat", role=AgentRole.SECURITY, side_effect_class=SideEffect.SE0,
                             title="Threat model (STRIDE) of the changed trust boundaries",
                             depends_on=[contract.id] if contract else [], acceptance_refs=list(ac_ids),
                             budget=tier_budget(tier, AgentRole.SECURITY))
        tasks.insert(1 if contract else 0, threat)
        by_id[threat.id] = threat
    gates = [t.id for t in tasks if t.output_contract or (t.role is AgentRole.SECURITY and t.id == "T-threat")]
    for g in gates:
        # a gate (contract / threat model) runs BEFORE the builders: a model plan making it depend on a builder would
        # form a cycle once every builder is made to depend on the gate below. The test plan only gates QA, so it may
        # wait for the API builders (it plans against their api-spec@1) — only QA dependencies are dropped there.
        drop = frozenset({AgentRole.QA}) if by_id[g].role is AgentRole.TEST_PLANNER else BUILDER_ROLES
        by_id[g].depends_on = [d for d in by_id[g].depends_on if d in by_id and by_id[d].role not in drop]
    for t in tasks:
        if t.role in BUILDER_ROLES:
            t.depends_on = list(dict.fromkeys([*t.depends_on, *[g for g in gates if g != t.id
                                                                 and gates_builder(by_id[g], t)]]))
    if gates and "T-threat" in by_id and contract is not None and contract.id not in by_id["T-threat"].depends_on:
        by_id["T-threat"].depends_on.append(contract.id)
    revised = WorkPlan(tasks=tasks, risk_tier=tier)
    # serialise concurrent writers with overlapping ownership (later task waits for the earlier one)
    writers = [t for t in tasks if t.ownership_paths]
    for i, a in enumerate(writers):
        for b in writers[i + 1:]:
            if not revised.ordered(a.id, b.id) and ownership_conflict(a.ownership_paths, b.ownership_paths):
                b.depends_on.append(a.id)
                revised = WorkPlan(tasks=tasks, risk_tier=tier)
    for v in [t for t in tasks if t.role is AgentRole.VERIFIER]:
        others = [t.id for t in tasks if t.role is not AgentRole.VERIFIER and t.id not in revised.ancestors(v.id)
                  and v.id not in revised.ancestors(t.id)]
        sinks = [s for s in WorkPlan(tasks=[t for t in tasks if t.role is not AgentRole.VERIFIER] or tasks,
                                     risk_tier=tier).sinks() if s in others]
        v.depends_on = list(dict.fromkeys([*v.depends_on, *sinks]))
        revised = WorkPlan(tasks=tasks, risk_tier=tier)
    return with_verifier(revised)


def pre_mortem(plan: WorkPlan, tier: RiskTier) -> list[str]:
    out: list[str] = []
    builders = [t for t in plan.tasks if t.role in BUILDER_ROLES]
    if len(builders) > 1:
        out.append("parallel slices may diverge from the interface contract; contract tests must run in G3")
    if at_least(tier, RiskTier.T3):
        out.append("production verification (G6) may require a rollback; rollback readiness evidence is mandatory")
        out.append("sensitive data/permission paths may leak through logs or error messages; security review "
                   "must cite scanner output")
    if any(t.role is AgentRole.DATABASE for t in plan.tasks):
        out.append("a schema migration may not be backward compatible; the data model must flag it with rollback steps "
                   "and the backend builders must ship them (design review checks it)")
    out.append("flaky tests could mask regressions; failure attribution must classify before any retry")
    return out


def with_specialists(plan: WorkPlan, spec: SpecDraft, tier: RiskTier) -> WorkPlan:
    """Model plans get the layer specialists too (builder_split): a generalist developer task whose ACs are all UI
    becomes a frontend task, one whose ACs are API/data/logic without UI a backend task, all LLM/RAG/agent ACs an
    ai_engineer task and all third-party integration ACs an integration task (the last two at any tier). Mixed or
    unknown ACs keep the developer (tasks are re-roled, never split, so ids, ownership and dependencies stay as the
    model planned them)."""
    by_ac = {a.ac_id: a for a in spec.acceptance}
    changed = False
    tasks = [t.model_copy(deep=True) for t in plan.tasks]
    for t in tasks:
        acs = [by_ac[r] for r in t.acceptance_refs if r in by_ac]
        if t.role is not AgentRole.DEVELOPER or not acs or len(acs) != len(t.acceptance_refs):
            continue
        split = builder_split(acs, tier)
        if len(split) == 1 and split[0][0] is not AgentRole.DEVELOPER and split[0][1] == acs:
            t.role = split[0][0]
            changed = True
    return WorkPlan(tasks=tasks, risk_tier=plan.risk_tier) if changed else plan


def with_architecture(plan: WorkPlan, spec: SpecDraft, tier: RiskTier, work_item_id: str) -> WorkPlan:
    """Model plans get the architecture deliverables of every tier too: the architect's interface contract (T-contract,
    design-note@1) and the threat model (T-threat, security-report@1) when the model left them out. The contract gates
    the builders and the data-model / UI design tasks; the threat model runs after the contract and gates the builders.
    A builder upstream of an existing contract is never made to wait for it (no cycle). Idempotent."""
    tasks = [t.model_copy(deep=True) for t in plan.tasks]
    ids = {t.id for t in tasks}
    all_ac = [a.ac_id for a in spec.acceptance]
    changed = False

    def fresh(base: str) -> str:
        n, out = 2, base
        while out in ids:
            out, n = f"{base}-{n}", n + 1
        ids.add(out)
        return out

    contract = next((t for t in tasks if t.output_contract and t.role is AgentRole.ARCHITECT), None)
    if contract is None and needs_contract_first(spec, tier, 1):
        contract = PlannedTask(id=fresh("T-contract"), role=AgentRole.ARCHITECT, side_effect_class=SideEffect.SE0,
                               title="Define the interface contract (API/schema/events) for the change",
                               acceptance_refs=all_ac, output_contract=f"contract://{work_item_id}/interface",
                               budget=tier_budget(tier, AgentRole.ARCHITECT))
        for t in tasks:
            if t.role in BUILDER_ROLES or t.role in (AgentRole.DATABASE, AgentRole.DESIGNER):
                t.depends_on = list(dict.fromkeys([*t.depends_on, contract.id]))
        tasks.insert(0, contract)
        changed = True
    by_id = {t.id: t for t in tasks}
    cur = WorkPlan(tasks=tasks, risk_tier=tier)
    has_threat = any(t.role is AgentRole.SECURITY and not any(by_id[d].role in BUILDER_ROLES for d in cur.ancestors(t.id)
                                                              if d in by_id)
                     for t in tasks)
    if not has_threat and needs_threat_model(tier):
        upstream = cur.ancestors(contract.id) if contract is not None else set()
        threat = PlannedTask(id=fresh("T-threat"), role=AgentRole.SECURITY, side_effect_class=SideEffect.SE0,
                             title="Threat model (STRIDE) of the changed trust boundaries",
                             depends_on=[contract.id] if contract is not None else [], acceptance_refs=all_ac,
                             budget=tier_budget(tier, AgentRole.SECURITY))
        for t in tasks:
            if t.role in BUILDER_ROLES and t.id not in upstream:
                t.depends_on = list(dict.fromkeys([*t.depends_on, threat.id]))
        at = next((i + 1 for i, t in enumerate(tasks) if contract is not None and t.id == contract.id), 0)
        tasks.insert(at, threat)
        changed = True
    return WorkPlan(tasks=tasks, risk_tier=plan.risk_tier) if changed else plan


def with_data(plan: WorkPlan, spec: SpecDraft, tier: RiskTier, work_item_id: str) -> WorkPlan:
    """Model plans get the data-model task too (data_model_task): after the contract, before every builder it gates."""
    if any(t.role is AgentRole.DATABASE for t in plan.tasks):
        return plan
    tasks = [t.model_copy(deep=True) for t in plan.tasks]
    contract = next((t for t in tasks if t.output_contract and t.role is AgentRole.ARCHITECT), None)
    data = data_model_task(spec, tier, work_item_id, [contract.id] if contract else [])
    if data is None:
        return plan
    for t in tasks:
        if t.role in BUILDER_ROLES and gates_builder(data, t):
            t.depends_on = list(dict.fromkeys([*t.depends_on, data.id]))
    at = next((i + 1 for i, t in reversed(list(enumerate(tasks))) if t.role not in BUILDER_ROLES and t.output_contract), 0)
    return WorkPlan(tasks=[*tasks[:at], data, *tasks[at:]], risk_tier=tier)


def with_design(plan: WorkPlan, spec: SpecDraft, tier: RiskTier, work_item_id: str) -> WorkPlan:
    """Model plans get the UI/UX design task too (ui_design_task): after the contract, before every builder."""
    if any(t.role is AgentRole.DESIGNER for t in plan.tasks):
        return plan
    tasks = [t.model_copy(deep=True) for t in plan.tasks]
    contract = next((t for t in tasks if t.output_contract and t.role is AgentRole.ARCHITECT), None)
    design = ui_design_task(spec, tier, work_item_id, [contract.id] if contract else [])
    if design is None:
        return plan
    for t in tasks:
        if t.role in BUILDER_ROLES and gates_builder(design, t):
            t.depends_on = list(dict.fromkeys([*t.depends_on, design.id]))
    at = next((i + 1 for i, t in reversed(list(enumerate(tasks))) if t.role not in BUILDER_ROLES and t.output_contract), 0)
    return WorkPlan(tasks=[*tasks[:at], design, *tasks[at:]], risk_tier=tier)


def is_stage3_task(t: PlannedTask) -> bool:
    """SDLC step 3 (System Architecture & Design): the interface contract, the data model and the threat model."""
    return ((t.role is AgentRole.ARCHITECT and bool(t.output_contract)) or t.role is AgentRole.DATABASE
            or (t.role is AgentRole.SECURITY and t.id.startswith("T-threat")))


def stage_ordered(plan: WorkPlan) -> WorkPlan:
    """The SDLC steps unlock strictly in order: step 4 (UI/UX design) starts only after EVERY step-3 task is done — and a
    design task is done only once the requester approved it — so each UI/UX task depends on every step-3 task (the
    builders of step 5 already depend on every design task, gates_builder). A step-3 task that itself waits for a UI/UX
    task is left alone (no cycle)."""
    tasks = [t.model_copy(deep=True) for t in plan.tasks]
    stage3 = [t.id for t in tasks if is_stage3_task(t)]
    if not stage3:
        return plan
    probe = WorkPlan(tasks=tasks, risk_tier=plan.risk_tier)
    for t in tasks:
        if t.role is not AgentRole.DESIGNER:
            continue
        add = [d for d in stage3 if d != t.id and t.id not in probe.ancestors(d)]
        t.depends_on = list(dict.fromkeys([*t.depends_on, *add]))
    return WorkPlan(tasks=tasks, risk_tier=plan.risk_tier)


def consensus(plan: WorkPlan, spec: SpecDraft, tier: RiskTier, work_item_id: str,
              planner_label: str = "rule planner") -> WorkPlan:
    """planner → architect → critic, ≤3 rounds. Always run for T3+ (required); for lower tiers one critic pass
    with repair is applied but consensus is not required. Re-planning notes in the spec are stripped first; their latest
    human guidance is sealed into the plan as a `revision_guidance=` note (part of the plan hash)."""
    guidance = replan_guidance(spec)
    spec = without_replan_context(spec)
    ac_ids = [a.ac_id for a in spec.acceptance]
    required = TIER_PROFILES[tier].planning_consensus
    rounds: list[ConsensusRound] = []
    if documentation_only(spec):
        current = plan  # documents only: no contract / threat model / data model / UI design / test plan to add
    else:
        current = with_architecture(with_specialists(plan, spec, tier), spec, tier, work_item_id)
        current = with_design(with_data(current, spec, tier, work_item_id), spec, tier, work_item_id)
        current = stage_ordered(with_teams(current, spec, tier, work_item_id))
    for n in range(1, MAX_ROUNDS + 1):
        arch = architect_review(current, tier)
        findings = critique(current, ac_ids, tier)
        rounds.append(ConsensusRound(round=n, planner=f"{planner_label}: {'proposed' if n == 1 else 'revised'} plan "
                                                     f"({len(current.tasks)} tasks)",
                                     architect="accepted" if not arch else f"requested changes: {'; '.join(arch)}",
                                     critic=findings, resolved=not findings))
        if not findings or n == MAX_ROUNDS:
            break
        current = stage_ordered(repair(current, findings, ac_ids, tier, work_item_id))
        if not required:
            # lower tiers: single repair pass, verify once more and stop
            final = critique(current, ac_ids, tier)
            rounds.append(ConsensusRound(round=n + 1, planner=f"{planner_label}: revised plan",
                                         architect="accepted" if not architect_review(current, tier) else "changes",
                                         critic=final, resolved=not final))
            break
    agreed = rounds[-1].resolved
    pm = pre_mortem(current, tier) if required else []
    current = prioritize(current)
    notes = [f"risk_tier={tier.value}", *ordering_notes(current),
             *(f"round {r.round}: architect {r.architect}; critic: {'; '.join(r.critic) or 'no findings'}"
               for r in rounds),
             *(f"pre-mortem: {p}" for p in pm)]
    if any(t.role is AgentRole.DATABASE for t in current.tasks):
        notes.append(MIGRATION_SAFETY_NOTE)
    if required and not agreed:
        notes.append("consensus NOT reached: plan approval must be refused until findings are resolved")
    if guidance:
        notes.append(f"{REVISION_NOTE_PREFIX}{guidance}")
    return current.model_copy(update={"consensus_required": required, "consensus_agreed": agreed, "rounds": rounds,
                                      "pre_mortem": pm, "consensus_notes": notes}).sealed()
