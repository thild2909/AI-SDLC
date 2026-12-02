"""FeatureGraph team-supervisor repair loop (team-review@1) and post-implementation API spec sync (api-spec@1)."""
from __future__ import annotations

import json
from typing import ClassVar

from msn_ai.agents import RunRequest
from msn_ai.agents.graph import TEAM_REVIEW_OUTCOME, team_review_of, upstream_artifacts
from msn_ai.agents.harness import build_contract
from msn_ai.core.vocabulary import AgentRole, RiskTier, SideEffect
from msn_ai.product.models import AcceptanceCriterion, PlannedTask, WorkPlan
from msn_ai.product.planning import tier_budget

from .conftest import Env, Orchestrator

TENANT = "tenant-a"
ACS = [AcceptanceCriterion(ac_id="AC-1", statement="The orders page shows a submit button", given="g", when="w",
                           then="t", verification_methods=["e2e"], min_proof_level="P2"),
       AcceptanceCriterion(ac_id="AC-2", statement="POST /api/orders endpoint returns 201", given="g", when="w",
                           then="t", verification_methods=["api_test"], min_proof_level="P2")]
API_SPEC = {"openapi": "3.0.3", "paths": {"/api/orders": {"post": {"responses": {"201": {"type": "object"}}}}}}
BE_OUT = json.dumps({"result_summary": {"summary": "orders api", "acceptance_refs": ["AC-2"], "files_changed": []},
                     "api_spec": API_SPEC})
FE_OUT = json.dumps({"result_summary": {"summary": "orders page", "acceptance_refs": ["AC-1"], "files_changed": []}})


def _task(id_: str, role: AgentRole, deps: list[str] | None = None, refs: list[str] | None = None) -> PlannedTask:
    se = SideEffect.SE1 if role in (AgentRole.FRONTEND, AgentRole.BACKEND, AgentRole.QA) else SideEffect.SE0
    return PlannedTask(id=id_, role=role, title=f"task {id_}", depends_on=deps or [], side_effect_class=se,
                       acceptance_refs=refs or ["AC-1", "AC-2"],
                       ownership_paths=[f"src/{id_}/**"] if se is SideEffect.SE1 else [],
                       budget=tier_budget(RiskTier.T2, role))


def _plan() -> WorkPlan:
    return WorkPlan(tasks=[
        _task("T-01-fe", AgentRole.FRONTEND, refs=["AC-1"]), _task("T-01-be", AgentRole.BACKEND, refs=["AC-2"]),
        _task("T-sup-development", AgentRole.SUPERVISOR, ["T-01-fe", "T-01-be"]),
        _task("T-01-qa", AgentRole.QA, ["T-sup-development"]),
        _task("T-verify", AgentRole.VERIFIER, ["T-01-qa"]),
    ], risk_tier=RiskTier.T2).sealed()


def _review(verdicts: dict[str, str]) -> str:
    return json.dumps({"team": "development", "summary": "s", "members": [
        {"task_id": t, "verdict": v, "guidance": "call POST /api/orders, not /orders" if v == "needs_fix" else ""}
        for t, v in verdicts.items()], "integration_findings": [{"severity": "high", "summary": "fe/be path mismatch",
                                                                "tasks": ["T-01-fe", "T-01-be"]}]})


class TeamOrchestrator(Orchestrator):
    """Answers a supervisor's team review like the Go orchestrator (wil-team-supervisor): needs_fix + reopen."""

    reviews: ClassVar[list[str]] = []

    def step_input(self, view):  # type: ignore[no-untyped-def]
        inp = super().step_input(view)
        for n in view.nodes:
            if n.status == "awaiting_verification" and n.outcome.startswith(TEAM_REVIEW_OUTCOME):
                tr = json.loads(n.outcome[len(TEAM_REVIEW_OUTCOME):])
                self.reviews.append(n.outcome)
                inp["verdicts"][n.task_id] = {"verdict": "needs_fix", "reopen": tr["needs_fix"],
                                              "guidance": "team review"}
        return inp


def test_supervisor_reopens_member_then_rereviews(env: Env) -> None:
    env.harness.outputs = {"T-01-be": [BE_OUT], "T-01-fe": [FE_OUT],
                           "T-sup-development": [_review({"T-01-fe": "needs_fix", "T-01-be": "pass"}),
                                                 _review({"T-01-fe": "pass", "T-01-be": "pass"})]}
    runner = env.runner()
    orch = TeamOrchestrator(runner, TENANT)
    orch.reviews = []
    view = runner.start(RunRequest(tenant_id=TENANT, work_item_id="WI-1", plan=_plan(), acceptance=tuple(ACS),
                                   spec_id="S", spec_version=1, repo_ref="r", base_commit="abc", project_id="p"))
    done = orch.drive(view)
    assert done.status == "completed", done
    assert len(orch.reviews) == 1 and '"T-01-fe"' in orch.reviews[0] and '"T-01-be"' not in orch.reviews[0].split(
        "needs_fix")[1]
    fe = env.harness.started("T-01-fe")
    assert len(fe) == 2 and len(env.harness.started("T-01-be")) == 1  # only the reopened member re-ran
    goal = fe[1].contract.goal
    assert "Team review by T-sup-development: call POST /api/orders" in goal
    assert '<api-spec task="T-01-be">' in goal  # sibling's ACTUAL api spec for the repair
    sup = env.harness.started("T-sup-development")
    assert len(sup) == 2  # re-review after the repair
    assert '<member-result task="T-01-fe">' in sup[0].contract.goal and "You supervise the team member tasks" in sup[0].contract.goal
    assert "Re-review the team after the repairs of T-01-fe" in sup[1].contract.goal
    # QA (downstream of the supervisor) ran once, after the re-review, and plans against the actual API spec
    qa = env.harness.started("T-01-qa")
    assert len(qa) == 1 and '<api-spec task="T-01-be">' in qa[0].contract.goal
    order = [s.idempotency_key.rsplit(":", 2)[1] for s in env.harness.starts]
    assert order.index("T-01-qa") > max(i for i, t in enumerate(order) if t == "T-sup-development")


def test_team_review_parsing_is_restricted_to_members() -> None:
    sup = _task("T-sup-development", AgentRole.SUPERVISOR, ["T-01-fe", "T-01-be"])
    out = _review({"T-01-fe": "needs_fix", "T-99": "needs_fix", "T-01-be": "pass"})
    tr = team_review_of(sup, out)
    assert tr["team"] == "development" and list(tr["needs_fix"]) == ["T-01-fe"] and tr["findings"]
    assert team_review_of(sup, _review({"T-01-fe": "pass"})) == {}
    assert team_review_of(_task("T-01-be", AgentRole.BACKEND), out) == {}
    assert team_review_of(sup, "not json") == {}


def test_upstream_artifacts_prefer_actual_api_spec_over_design_contract() -> None:
    contract = PlannedTask(id="T-contract", role=AgentRole.ARCHITECT, title="contract", side_effect_class=SideEffect.SE0,
                           output_contract="contract://wi/interface", budget=tier_budget(RiskTier.T2, AgentRole.ARCHITECT))
    be = _task("T-01-be", AgentRole.BACKEND, ["T-contract"], ["AC-2"])
    docs = _task("T-docs", AgentRole.DOCS, ["T-01-be"])
    fe = _task("T-01-fe", AgentRole.FRONTEND, ["T-contract"], ["AC-1"])
    by_id = {t.id: t for t in (contract, be, docs, fe)}
    state = {"nodes": {"T-contract": {"output_json": json.dumps({"interface_contract": "POST /orders", "modules": []})},
                       "T-01-be": {"output_json": BE_OUT}}}
    arts = upstream_artifacts(state, docs, by_id)  # type: ignore[arg-type]
    assert set(arts) == {"T-01-be"} and json.loads(arts["T-01-be"])["paths"]
    assert set(upstream_artifacts(state, fe, by_id)) == {"T-contract"}  # no api spec upstream: the contract  # type: ignore[arg-type]
    c = build_contract(tenant_id="t", project_id="p", work_item_id="wi", task=docs, tier=RiskTier.T2, spec_id="s",
                       spec_version=1, acceptance=ACS, repo_ref="r", base_commit="b", upstream_contracts={},
                       principal="u", upstream_artifacts=arts)
    assert "Actual API spec (api-spec@1) built by upstream task T-01-be" in c.goal


def test_backend_with_api_acceptance_must_publish_api_spec() -> None:
    be = _task("T-01-be", AgentRole.BACKEND, refs=["AC-2"])
    fe = _task("T-01-fe", AgentRole.FRONTEND, refs=["AC-1"])
    kw = {"tenant_id": "t", "project_id": "p", "work_item_id": "wi", "tier": RiskTier.T2, "spec_id": "s", "spec_version": 1,
              "acceptance": ACS, "repo_ref": "r", "base_commit": "b", "upstream_contracts": {}, "principal": "u"}
    assert "Post-implementation API spec sync" in build_contract(task=be, **kw).goal  # type: ignore[arg-type]
    assert "Post-implementation API spec sync" not in build_contract(task=fe, **kw).goal  # type: ignore[arg-type]
