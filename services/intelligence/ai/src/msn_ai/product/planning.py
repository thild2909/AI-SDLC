"""Work planning (docs/03 §5.1; Easy-Vibe EV7/EV9; OMC OM4).

- Vertical slices: each slice implements a group of ACs end-to-end, with disjoint ownership paths so slices fan out.
- Contract-first: when slices run in parallel (or tier ≥ T3, or T2 API work) an architect task produces the
  interface contract first; every implementation/QA node depends on it (contract gate in the FeatureGraph).
- T3+: planner → architect → critic consensus loop (≤3 rounds) with pre-mortem; findings are repaired by the
  planner deterministically; remaining findings mean consensus NOT agreed (plan approval must be refused).
"""
from __future__ import annotations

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


def rule_plan(spec: SpecDraft, tier: RiskTier, work_item_id: str) -> WorkPlan:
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
        s = slug(g[0].statement)
        s = s if s not in used_slugs else f"{s}-{i}"
        used_slugs.add(s)
        refs = [a.ac_id for a in g]
        dev_id = f"T-{i:02d}-dev"
        tasks.append(PlannedTask(id=dev_id, role=AgentRole.DEVELOPER, side_effect_class=SideEffect.SE1,
                                 title=f"Implement slice '{s}' ({', '.join(refs)}) end-to-end with unit tests",
                                 depends_on=list(gate), acceptance_refs=refs,
                                 ownership_paths=[f"src/{s}/**", f"tests/unit/{s}/**"],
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
    return with_verifier(WorkPlan(tasks=tasks, risk_tier=tier))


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
    notes = [f"risk_tier={tier.value}",
             *(f"round {r.round}: architect {r.architect}; critic: {'; '.join(r.critic) or 'no findings'}"
               for r in rounds),
             *(f"pre-mortem: {p}" for p in pm)]
    if required and not agreed:
        notes.append("consensus NOT reached: plan approval must be refused until findings are resolved")
    return current.model_copy(update={"consensus_required": required, "consensus_agreed": agreed, "rounds": rounds,
                                      "pre_mortem": pm, "consensus_notes": notes}).sealed()
