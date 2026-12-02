"""Plans used by the FeatureGraph tests (built with the real product planner)."""
from __future__ import annotations

from msn_ai.core.vocabulary import AgentRole, RiskTier, SideEffect
from msn_ai.product.models import AcceptanceCriterion, PlannedTask, SpecDraft, WorkPlan
from msn_ai.product.planning import consensus, rule_plan, tier_budget
from msn_ai.product.spec import rule_draft

T1_REQUEST = "Fix rounding of totals\n- Given 2.345 when the total is rounded then 2.35 is shown"
T2_REQUEST = """Add order export so that admins can reconcile orders
- Given orders exist, when an admin calls the export endpoint, then the API returns a CSV of orders
- Given no orders, when the export endpoint is called, then the API returns an empty CSV with headers
- Given an invalid date range, when export is requested, then the API returns 400
- Given a large range, when export is requested, then the response is streamed within 2 seconds"""


def spec_for(request: str, tier: RiskTier) -> SpecDraft:
    return rule_draft(request, [], tier)


def plan_for(request: str, tier: RiskTier, wi: str = "WI-1") -> tuple[WorkPlan, list[AcceptanceCriterion]]:
    spec = spec_for(request, tier)
    return consensus(rule_plan(spec, tier, wi), spec, tier, wi), spec.acceptance


def dev_plan_for(request: str, tier: RiskTier, wi: str = "WI-1") -> tuple[WorkPlan, list[AcceptanceCriterion]]:
    """The planned builder(s) + verifier only. Every tier now plans the architecture contract, threat model and test
    plan too; the graph-mechanics tests drive a single builder → verifier flow, so the read-only design tasks are
    dropped (dependencies pruned) from the real planner's output."""
    plan, acs = plan_for(request, tier, wi)
    keep = {t.id for t in plan.tasks if t.role in (AgentRole.DEVELOPER, AgentRole.VERIFIER)}
    tasks = [t.model_copy(update={"depends_on": [d for d in t.depends_on if d in keep]})
             for t in plan.tasks if t.id in keep]
    return plan.model_copy(update={"tasks": tasks}).sealed(), acs


def manual_plan(tasks: list[PlannedTask], tier: RiskTier = RiskTier.T1) -> WorkPlan:
    return WorkPlan(tasks=tasks, risk_tier=tier).sealed()


def task(id_: str, role: AgentRole = AgentRole.DEVELOPER, deps: list[str] | None = None,
         se: SideEffect = SideEffect.SE1, contract: str = "", paths: list[str] | None = None) -> PlannedTask:
    return PlannedTask(id=id_, role=role, title=f"task {id_}", depends_on=deps or [], side_effect_class=se,
                       acceptance_refs=["AC-1"], output_contract=contract,
                       ownership_paths=paths if paths is not None else ([f"src/{id_}/**"]
                                                                        if role is AgentRole.DEVELOPER else []),
                       budget=tier_budget(RiskTier.T1, role))
