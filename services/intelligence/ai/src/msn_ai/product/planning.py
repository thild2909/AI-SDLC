"""Work planning (docs/03 §5.1; Easy-Vibe EV7/EV9; OMC OM4).

- Vertical slices: each slice implements a group of ACs end-to-end, with disjoint ownership paths so slices fan out.
- Contract-first: when slices run in parallel (or tier ≥ T3, or T2 API work) an architect task produces the
  interface contract first; every implementation/QA node depends on it (contract gate in the FeatureGraph).
- T3+: planner → architect → critic consensus loop (≤3 rounds) with pre-mortem; findings are repaired by the
  planner deterministically; remaining findings mean consensus NOT agreed (plan approval must be refused).
"""
from __future__ import annotations

import re
from collections.abc import Sequence

from msn_ai.core.vocabulary import AgentRole, RiskTier, SideEffect, at_least
from msn_ai.decision.profiles import TIER_PROFILES

from .models import ConsensusRound, PlannedTask, SpecDraft, TaskBudget, WorkPlan
from .text import API_WORDS, slug

SLICE_SIZE = 3
MAX_ROUNDS = 3
READ_ONLY_ROLES = frozenset({AgentRole.ARCHITECT, AgentRole.SECURITY, AgentRole.REVIEWER, AgentRole.VERIFIER,
                             AgentRole.PLANNER, AgentRole.PRODUCT, AgentRole.BA})
BUILDER_ROLES = frozenset({AgentRole.DEVELOPER, AgentRole.QA, AgentRole.DEVOPS, AgentRole.DOCS})


def tier_budget(tier: RiskTier, role: AgentRole) -> TaskBudget:
    p = TIER_PROFILES[tier]
    b = p.budget
    tool_calls = min(b.tool_calls, 120) if role in READ_ONLY_ROLES else b.tool_calls
    return TaskBudget(tokens=b.tokens, usd=b.usd, wall_clock_sec=b.wall_clock_sec, tool_calls=tool_calls,
                      repair_loops=p.repair_loops)


def needs_contract_first(spec: SpecDraft, tier: RiskTier, slices: int) -> bool:
    api_like = any("api_test" in a.verification_methods or API_WORDS.search(a.statement) for a in spec.acceptance)
    return at_least(tier, RiskTier.T3) or slices > 1 or (at_least(tier, RiskTier.T2) and api_like)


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


def rule_plan(spec: SpecDraft, tier: RiskTier, work_item_id: str, touched_paths: Sequence[str] = ()) -> WorkPlan:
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
    if TIER_PROFILES[tier].requires_threat_model:
        tasks.append(PlannedTask(id="T-threat", role=AgentRole.SECURITY, side_effect_class=SideEffect.SE0,
                                 title="Threat model (STRIDE) of the changed trust boundaries",
                                 depends_on=list(gate), acceptance_refs=all_ac,
                                 budget=tier_budget(tier, AgentRole.SECURITY)))
        gate.append("T-threat")
    builders: list[str] = []
    used_slugs: set[str] = set()
    for i, g in enumerate(groups, start=1):
        named = named_paths(" ".join(f"{a.statement} {a.then}" for a in g))
        s = slug(named[0].rsplit("/", 1)[-1].rsplit(".", 1)[0]) if named else slug(g[0].statement)
        s = s if s not in used_slugs else f"{s}-{i}"
        used_slugs.add(s)
        refs = [a.ac_id for a in g]
        dev_id = f"T-{i:02d}-dev"
        owned = [f"src/{s}/**", f"tests/unit/{s}/**", *named, *(PROJECT_ROOT_FILES if i == 1 else [])]
        tasks.append(PlannedTask(id=dev_id, role=AgentRole.DEVELOPER, side_effect_class=SideEffect.SE1,
                                 title=f"Implement slice '{s}' ({', '.join(refs)}) end-to-end with unit tests",
                                 # later slices build on the project scaffold (manifests, configs) the first one creates
                                 depends_on=[*gate, *(["T-01-dev"] if i > 1 and not touched_paths and not contract_first else [])],  # greenfield without a contract
                                 acceptance_refs=refs, ownership_paths=list(dict.fromkeys(owned)),
                                 budget=tier_budget(tier, AgentRole.DEVELOPER)))
        builders.append(dev_id)
        if at_least(tier, RiskTier.T2):
            qa_id = f"T-{i:02d}-qa"
            # contract-first lets QA write reproduction tests against the contract in parallel with the developer
            tasks.append(PlannedTask(id=qa_id, role=AgentRole.QA, side_effect_class=SideEffect.SE1,
                                     title=f"Reproduce {', '.join(refs)} with integration/API tests",
                                     depends_on=list(gate) if contract_first else [dev_id], acceptance_refs=refs,
                                     ownership_paths=[f"tests/integration/{s}/**"],
                                     budget=tier_budget(tier, AgentRole.QA)))
            builders.append(qa_id)
    if at_least(tier, RiskTier.T2) and any(API_WORDS.search(a.statement) for a in acs):
        tasks.append(PlannedTask(id="T-docs", role=AgentRole.DOCS, side_effect_class=SideEffect.SE1,
                                 title="Update API/user documentation for the changed behaviour",
                                 depends_on=[b for b in builders if b.endswith("-dev")], acceptance_refs=all_ac,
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
    if not touched_paths:
        plan = qa_after_builders(plan)
    return with_verifier(plan)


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
    gate = [t.id for t in plan.tasks if t.output_contract or t.id == "T-threat"]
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
    if at_least(tier, RiskTier.T3) and not contracts:
        out.append("T3+ plans must be contract-first")
    for c in contracts:
        for t in plan.tasks:
            if t.role in BUILDER_ROLES and c.id not in plan.ancestors(t.id):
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
    devs = [t for t in tasks if t.role is AgentRole.DEVELOPER]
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
    contract = next((t for t in tasks if t.output_contract), None)
    if contract is None and (at_least(tier, RiskTier.T3) or any("contract" in f for f in findings)):
        contract = PlannedTask(id="T-contract", role=AgentRole.ARCHITECT, side_effect_class=SideEffect.SE0,
                               title="Define the interface contract (API/schema/events) for the change",
                               acceptance_refs=list(ac_ids), output_contract=f"contract://{work_item_id}/interface",
                               budget=tier_budget(tier, AgentRole.ARCHITECT))
        tasks.insert(0, contract)
        by_id[contract.id] = contract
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
        # form a cycle once every builder is made to depend on the gate below
        by_id[g].depends_on = [d for d in by_id[g].depends_on if d in by_id and by_id[d].role not in BUILDER_ROLES]
    for t in tasks:
        if t.role in BUILDER_ROLES:
            t.depends_on = list(dict.fromkeys([*t.depends_on, *[g for g in gates if g != t.id]]))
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
    out.append("flaky tests could mask regressions; failure attribution must classify before any retry")
    return out


def consensus(plan: WorkPlan, spec: SpecDraft, tier: RiskTier, work_item_id: str,
              planner_label: str = "rule planner") -> WorkPlan:
    """planner → architect → critic, ≤3 rounds. Always run for T3+ (required); for lower tiers one critic pass
    with repair is applied but consensus is not required."""
    ac_ids = [a.ac_id for a in spec.acceptance]
    required = TIER_PROFILES[tier].planning_consensus
    rounds: list[ConsensusRound] = []
    current = plan
    for n in range(1, MAX_ROUNDS + 1):
        arch = architect_review(current, tier)
        findings = critique(current, ac_ids, tier)
        rounds.append(ConsensusRound(round=n, planner=f"{planner_label}: {'proposed' if n == 1 else 'revised'} plan "
                                                     f"({len(current.tasks)} tasks)",
                                     architect="accepted" if not arch else f"requested changes: {'; '.join(arch)}",
                                     critic=findings, resolved=not findings))
        if not findings or n == MAX_ROUNDS:
            break
        current = repair(current, findings, ac_ids, tier, work_item_id)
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
    if required and not agreed:
        notes.append("consensus NOT reached: plan approval must be refused until findings are resolved")
    return current.model_copy(update={"consensus_required": required, "consensus_agreed": agreed, "rounds": rounds,
                                      "pre_mortem": pm, "consensus_notes": notes}).sealed()
