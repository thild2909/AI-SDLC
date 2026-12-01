"""Instinct → skill evolution: a consolidation proposal becomes a learned DRAFT; only a Loop C held-out adoption can
activate it (docs/00 §4 invariant 9), and provenance must match the memory skills index."""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, replace
from typing import Any

import pytest

from msn_ai.agents.skills import (
    LEARNED_MARKER,
    Actor,
    InMemorySkillStore,
    SkillError,
    SkillRegistry,
    loop_c_adoption_check,
    loop_c_target,
)
from msn_ai.evaluation import FULL, TASKS, CandidateKind, LoopC, SimulatedRunner
from msn_ai.evaluation.heldout import BenchmarkHeldoutEvaluator
from msn_ai.evaluation.loop_c import CandidateChange, InMemoryLoopCStore
from msn_ai.evaluation.metrics import TrialOutcome
from msn_ai.evaluation.models import BenchmarkTask
from msn_ai.evaluation.runner import RunnerInfo, TaskRunner, TrialSpec
from msn_ai.memory.store.types import SkillRecord
from msn_ai.memory.types import SkillProposal

T = "t1"
LEAD = Actor(T, "user:lead", frozenset({"lead"}))
ADMIN = Actor(T, "user:admin", frozenset({"admin"}))


def proposal(tenant: str = T, version: str = "1.0.0") -> SkillProposal:
    return SkillProposal(
        proposal_id="sp_abc", tenant_id=tenant, skill_id="playbook/flaky-db-tests", version=version,
        branch="proposals/t1/x", path="playbooks/flaky-db-tests.md", title="Playbook proposal: flaky db tests",
        body="# Flaky DB tests\n\nIsolate each test in a transaction and reset sequences.\n\n## Steps\n- a\n- b",
        pr_description="pr", learning_memory_id="mem_1", source_episode_ids=["ep_1", "ep_2", "ep_3"],
        signature="sig:flaky-db")


def record(p: SkillProposal, **kw: Any) -> SkillRecord:
    base: dict[str, Any] = {"tenant_id": p.tenant_id, "skill_id": p.skill_id, "version": p.version,
                            "tenant_scope": "tenant", "git_ref": p.branch, "signature": p.signature,
                            "description": p.title, "entry_tokens": 100, "status": "proposed",
                            "created_at": "2026-12-01T00:00:00Z"}
    return SkillRecord(**{**base, **kw})


class _Heldout:
    def heldout_tasks(self) -> Sequence[BenchmarkTask]:
        return [t.model_copy(update={"id": f"BT-9{i:02d}"}) for i, t in enumerate(TASKS[:4])]


@dataclass
class _Runner:
    base: TaskRunner
    verified: bool

    def info(self) -> RunnerInfo:
        return self.base.info()

    def preflight(self, task: BenchmarkTask) -> list[str]:
        return []

    def run_trial(self, spec: TrialSpec) -> TrialOutcome:
        return replace(self.base.run_trial(spec), verified=self.verified, claimed_complete=True)


def loop(target: str) -> LoopC:
    def runner_for(c: CandidateChange | None) -> TaskRunner:
        return _Runner(SimulatedRunner(), verified=c is not None)  # candidate beats baseline on the held-out set

    ev = BenchmarkHeldoutEvaluator(_Heldout(), FULL, runner_for, trials=3)
    return LoopC(InMemoryLoopCStore(), ev, owners={target: {"owner@acme"}}, min_shadow_runs=1)


def test_import_creates_learned_draft_with_provenance() -> None:
    reg = SkillRegistry(InMemorySkillStore())
    p = proposal()
    v = reg.import_proposal(LEAD, p, record(p))
    assert v.status == "draft" and v.skill_id == "playbook/flaky-db-tests" and v.version == "1.0.0"
    assert v.change_note.startswith(LEARNED_MARKER) and "proposal=sp_abc" in v.change_note
    assert "memory=mem_1" in v.change_note and "episodes=3" in v.change_note
    assert v.summary == "Isolate each test in a transaction and reset sequences."


@pytest.mark.parametrize(("rec", "code"), [
    (None, "NOT_FOUND"),
    ("other-signature", "NOT_FOUND"),
    ("active", "CONFLICT"),
])
def test_import_requires_a_recorded_matching_proposal(rec: str | None, code: str) -> None:
    reg = SkillRegistry(InMemorySkillStore())
    p = proposal()
    r = None if rec is None else record(p, signature=rec) if rec == "other-signature" else record(p, status=rec)
    with pytest.raises(SkillError) as e:
        reg.import_proposal(LEAD, p, r)
    assert e.value.code == code


def test_import_is_tenant_bound_and_role_gated() -> None:
    reg = SkillRegistry(InMemorySkillStore())
    other = proposal(tenant="t2")
    with pytest.raises(SkillError) as e:
        reg.import_proposal(LEAD, other, record(other))
    assert e.value.code == "FORBIDDEN"  # no learning across tenants
    with pytest.raises(SkillError) as e2:
        reg.import_proposal(Actor(T, "user:dev", frozenset({"member"})), proposal(), record(proposal()))
    assert e2.value.code == "FORBIDDEN"


def test_learned_skill_cannot_be_activated_without_loop_c() -> None:
    reg = SkillRegistry(InMemorySkillStore())  # no adoption check wired ⇒ fail closed
    p = proposal()
    v = reg.import_proposal(LEAD, p, record(p))
    with pytest.raises(SkillError) as e:
        reg.activate(ADMIN, v.skill_id, v.version)
    assert e.value.code == "FORBIDDEN" and loop_c_target(v.skill_id) in str(e.value)


def test_learned_skill_activates_only_after_held_out_adoption_of_that_version() -> None:
    target = loop_c_target("playbook/flaky-db-tests")
    lc = loop(target)
    reg = SkillRegistry(InMemorySkillStore(), adoption_check=loop_c_adoption_check(lc))
    p = proposal()
    v = reg.import_proposal(LEAD, p, record(p))
    with pytest.raises(SkillError):
        reg.activate(ADMIN, v.skill_id, v.version)  # proposed only: not adopted yet

    c = lc.propose(T, CandidateKind.SKILL, target, {"skill_id": v.skill_id, "version": v.version}, "agent:learner",
                   touched_paths=["agents/skills/playbook/flaky-db-tests.md"], source_tenants=[T])
    lc.start_shadow(T, c.candidate_id, "system")
    lc.record_shadow(T, c.candidate_id, runs=1)
    lc.evaluate(T, c.candidate_id)
    lc.approve(T, c.candidate_id, "owner@acme", True, "uplift on held-out")
    lc.adopt(T, c.candidate_id, "release-bot")

    active = reg.activate(ADMIN, v.skill_id, v.version)
    assert active.status == "active"
    # a later learned version is NOT covered by the earlier adoption
    p2 = proposal(version="1.1.0")
    v2 = reg.import_proposal(LEAD, p2, record(p2))
    with pytest.raises(SkillError):
        reg.activate(ADMIN, v2.skill_id, v2.version)


def test_hand_authored_skills_are_unaffected() -> None:
    from msn_ai.agents.skills import NewSkillVersion

    reg = SkillRegistry(InMemorySkillStore())
    v = reg.create_version(LEAD, NewSkillVersion(skill_id="api-versioning", title="API versioning",
                                                 summary="Never break clients.", body="- add fields"))
    assert reg.activate(ADMIN, v.skill_id, v.version).status == "active"


def test_http_from_proposal_and_discovery_and_research(monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi.testclient import TestClient

    from msn_ai.http_api import create_app

    monkeypatch.setenv("MSN_ENV", "test")
    monkeypatch.setenv("MSN_AUTH_DEV_TOKENS", "lead=t1:lead:lead,admin=t1:admin:admin,viewer=t1:v:viewer")
    p = proposal()

    class Store:
        def list_skills(self, tenant_id: str) -> list[SkillRecord]:
            return [record(p)] if tenant_id == T else []

    class Deps:
        memory_manager = type("M", (), {"store": Store()})()
        skill_registry = SkillRegistry(InMemorySkillStore())
        product_engine = None

    from msn_ai.product import ProductIntelligence

    Deps.product_engine = ProductIntelligence()  # type: ignore[assignment]
    client = TestClient(create_app(Deps()))
    h = {"authorization": "Bearer lead"}
    body = {k: v for k, v in p.model_dump(mode="json", by_alias=False).items() if k not in ("target_repo", "status")}
    camel = {"proposalId": body["proposal_id"], "tenantId": body["tenant_id"], "skillId": body["skill_id"],
             "version": body["version"], "title": body["title"], "body": body["body"],
             "learningMemoryId": body["learning_memory_id"], "sourceEpisodeIds": body["source_episode_ids"],
             "signature": body["signature"]}
    r = client.post("/v1/skills:fromProposal", json=camel, headers=h)
    assert r.status_code == 201 and r.json()["status"] == "draft" and r.json()["changeNote"].startswith(LEARNED_MARKER)
    r2 = client.post("/v1/skills:activate", json={"skillId": camel["skillId"], "version": "1.0.0"},
                     headers={"authorization": "Bearer admin"})
    assert r2.status_code == 403
    forged = {**camel, "signature": "forged"}
    assert client.post("/v1/skills:fromProposal", json={**forged, "version": "2.0.0"}, headers=h).status_code == 404

    d = client.post("/v1/product:discover", json={"request": "Build a dashboard to monitor our logistics operations.",
                                                  "tier": "T3"}, headers=h)
    assert d.status_code == 200 and d.json()["ready"] is False and d.json()["phase"] == "discover"
    assert {g["topic"] for g in d.json()["gaps"]} >= {"problem", "evidence"}
    assert client.post("/v1/product:discover", json={"request": "x y z", "tier": "T9"}, headers=h).status_code == 400
    assert client.post("/v1/product:discover", json={"request": "x y z"},
                       headers={"authorization": "Bearer viewer"}).status_code == 403

    dossier = {"question": "Which queue for jobs?", "options": ["A", "B"], "recommendation": "A",
               "sources": [{"id": "s1", "url": "https://docs.temporal.io/x", "retrievedAt": "2026-12-01T00:00:00Z",
                            "retrieved_at": "2026-12-01T00:00:00Z"}],
               "claims": [{"id": "CLM-1", "statement": "Workflows are durable", "supports": ["s1"]}]}
    dossier["sources"][0].pop("retrievedAt")
    a = client.post("/v1/research:assess", json={"dossier": dossier}, headers=h)
    assert a.status_code == 200 and a.json()["claims"][0]["verdict"] == "verified" and a.json()["adrReady"] is True
    assert "## Evidence" in a.json()["adrEvidence"]
    assert client.post("/v1/research:assess", json={"dossier": {"question": "q"}}, headers=h).status_code == 400
