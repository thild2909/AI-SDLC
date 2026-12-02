"""The FeatureGraph calls the `model_tier` judgment point for every agent run (shadow ⇒ agreement stats accumulate)."""
from __future__ import annotations

from collections.abc import Mapping, Sequence

from msn_ai.agents import FeatureGraphRunner, GraphDeps, RunRequest
from msn_ai.agents.graph import estimated_size, judge_model_tier
from msn_ai.agents.harness import GrpcHarness
from msn_ai.core.vocabulary import AgentRole, DecidedBy, RiskTier
from msn_ai.decision import ClosedQuestion, InMemoryJudgmentStore, build_decision_plane

from .conftest import Env, Orchestrator
from .plans import T1_REQUEST, dev_plan_for, task


class Mechanical:
    model_id = "fake-judge"

    def answer(self, point_id: str, questions: Sequence[ClosedQuestion], context: str) -> Mapping[str, object]:
        if point_id == "model_tier":
            return {"requires_deep_reasoning": False, "novel_design": False, "mechanical_change": True,
                    "cross_cutting": False}
        return {q.id: (q.options[0] if q.type == "enum" else q.min if q.type == "scale" else False) for q in questions}


def test_every_agent_run_records_a_shadow_model_tier_judgment(env: Env) -> None:
    store = InMemoryJudgmentStore()
    plane = build_decision_plane(store=store, model=Mechanical(), modes="needs_human=off")
    runner = FeatureGraphRunner(deps=GraphDeps(harness=GrpcHarness(env.channel), plane=plane),
                                checkpointer=env.checkpointer)
    plan, acs = dev_plan_for(T1_REQUEST, RiskTier.T1)
    view = runner.start(RunRequest(tenant_id="tenant-a", work_item_id="WI-1", plan=plan, acceptance=tuple(acs)))
    view = Orchestrator(runner, "tenant-a").drive(view)
    assert view.status == "completed"
    recs = store.list("tenant-a", "model_tier")
    assert {r.subject_id.split(":")[1] for r in recs} == {"T-01-dev", "T-verify"}
    assert all(r.mode == "shadow" and r.decided_by is DecidedBy.RULE and r.model_output is not None for r in recs)
    stats = plane.agreement_stats("tenant-a", "model_tier")
    assert stats.samples == 2 and stats.model_errors == 0
    assert not store.list("tenant-b", "model_tier")


def test_failed_attempts_escalate_and_judgment_errors_never_block() -> None:
    plane = build_decision_plane(store=InMemoryJudgmentStore(), model=None)
    t = task("T-1", paths=["src/a/**", "src/b/**"])
    first = judge_model_tier(plane, t, RiskTier.T1, 1, "t1", "WI:T-1:1")
    third = judge_model_tier(plane, t, RiskTier.T1, 3, "t1", "WI:T-1:3")
    assert first["model_tier"] == "balanced" and third["model_tier"] == "frontier"  # 2 failures ⇒ +2 (capped)
    assert estimated_size(t) == "m" and estimated_size(task("T-2", role=AgentRole.ARCHITECT)) == "xs"

    class Broken:
        def decide(self, *a: object, **k: object) -> object:
            raise RuntimeError("store down")

    assert judge_model_tier(Broken(), t, RiskTier.T1, 1, "t1", "x") == {}  # type: ignore[arg-type]
