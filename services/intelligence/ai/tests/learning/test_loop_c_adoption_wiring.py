"""Loop C end to end through the HTTP surface (propose → shadow → shadow results → sealed held-out evaluate → approve →
adopt → rollback) and the runtime effect of ADOPTED payloads: skill lessons, role prompts, learned-skill activation,
router weights (HTTP + AdoptionService gRPC), DSPy optimisation on the learning → Loop C path."""
from __future__ import annotations

import socket
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, replace
from types import SimpleNamespace
from typing import Any

import grpc
import pytest
from fastapi import FastAPI, Header, HTTPException
from fastapi.testclient import TestClient
from lfx import auth_lesson, make_learning_fx, validate_and_approve, write_record
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2

from msn_ai.agents.skills import (
    LEARNED_MARKER,
    Actor,
    InMemorySkillStore,
    NewSkillVersion,
    SkillContextSources,
    SkillError,
    SkillRegistry,
    loop_c_adoption_check,
)
from msn_ai.context.sources import BuiltinContextSources
from msn_ai.core.server import build_server
from msn_ai.core.settings import Settings
from msn_ai.core.vocabulary import AgentRole
from msn_ai.evaluation import FULL, TASKS, LoopC, SimulatedRunner
from msn_ai.evaluation.admin import LoopCAdmin, OwnerMap, mount_loop_c
from msn_ai.evaluation.heldout import BenchmarkHeldoutEvaluator, UnconfiguredHeldoutEvaluator, split_catalog
from msn_ai.evaluation.loop_c import CandidateChange, InMemoryLoopCStore
from msn_ai.evaluation.metrics import TrialOutcome
from msn_ai.evaluation.models import BenchmarkTask
from msn_ai.evaluation.runner import RunnerInfo, TaskRunner, TrialSpec
from msn_ai.http_api import Principal
from msn_ai.learning import adoption_grpc
from msn_ai.learning.adopted import LoopCAdoptions
from msn_ai.learning.http import mount_learning
from msn_ai.learning.loop_c_http import mount_loop_c_lifecycle
from msn_ai.memory import InMemoryMemoryStore, MemoryActor

T = "t_lc"
USERS = {"lead": ("user:lead", {"lead"}), "admin": ("user:admin", {"admin"}), "owner": ("user:owner", {"owner"}),
         "member": ("user:dev", {"member"}), "svc": ("service:platform", {"admin"})}
HELDOUT = [t.model_copy(update={"id": f"BT-9{i:02d}"}) for i, t in enumerate(TASKS[:3])]


class Provider:
    def heldout_tasks(self) -> Sequence[BenchmarkTask]:
        return HELDOUT


@dataclass
class Flip:
    base: TaskRunner
    verified: bool

    def info(self) -> RunnerInfo:
        return self.base.info()

    def preflight(self, task: BenchmarkTask) -> list[str]:
        return []

    def run_trial(self, spec: TrialSpec) -> TrialOutcome:
        return replace(self.base.run_trial(spec), verified=self.verified, claimed_complete=True)


def loop(evaluator: Any = None) -> LoopC:
    def runner_for(c: CandidateChange | None) -> TaskRunner:
        return Flip(SimulatedRunner(), c is not None)  # the candidate wins on the held-out set

    ev = evaluator or BenchmarkHeldoutEvaluator(Provider(), FULL, runner_for, trials=3)
    return LoopC(InMemoryLoopCStore(), ev, owners=OwnerMap({"*": {"*"}}), min_shadow_runs=2)


def client(lc: LoopC | None, **deps: Any) -> TestClient:
    def auth(x_user: str = Header(default="")) -> Principal:
        if x_user not in USERS:
            raise HTTPException(401, "authentication required")
        who, roles = USERS[x_user]
        return Principal(T, who, frozenset(roles))

    d = SimpleNamespace(loop_c=lc, loop_c_admin=LoopCAdmin(lc) if lc else None, **deps)
    app = FastAPI()
    mount_loop_c(app, d, auth)
    mount_loop_c_lifecycle(app, d, auth)
    if getattr(d, "memory_manager", None) is not None:
        mount_learning(app, d, auth)
    return TestClient(app)


def h(u: str) -> dict[str, str]:
    return {"x-user": u}


def adopt_via_http(c: TestClient, kind: str, target: str, payload: dict[str, Any],
                   touched: list[str] | None = None) -> dict[str, Any]:
    r = c.post("/v1/loop-c/candidates", json={"kind": kind, "target": target, "payload": payload,
                                              "touchedPaths": touched or []}, headers=h("lead"))
    assert r.status_code == 201, r.text
    cid = r.json()["candidate_id"]
    assert c.post(f"/v1/loop-c/candidates/{cid}:shadow", headers=h("owner")).json()["state"] == "shadow"
    r = c.post(f"/v1/loop-c/candidates/{cid}:shadow-results", json={"runs": 2}, headers=h("svc"))
    assert r.json()["shadow"]["runs"] == 2
    r = c.post(f"/v1/loop-c/candidates/{cid}:evaluate", headers=h("owner"))
    assert r.status_code == 200 and r.json()["state"] == "evaluated", r.text
    assert c.post(f"/v1/loop-c/candidates/{cid}:approve", json={"approved": True}, headers=h("owner")).status_code == 200
    r = c.post(f"/v1/loop-c/candidates/{cid}:adopt", headers=h("admin"))
    assert r.status_code == 200, r.text
    return dict(r.json())


# --------------------------------------------------------------------------------------------- HTTP lifecycle
def test_lifecycle_endpoints_enforce_roles_and_invariants() -> None:
    lc = loop()
    c = client(lc)
    body = {"kind": "prompt", "target": "prompt:developer", "payload": {"append_markdown": "Run tests first."}}
    assert c.post("/v1/loop-c/candidates", json=body, headers=h("member")).status_code == 403
    sealed = c.post("/v1/loop-c/candidates", json={**body, "touchedPaths": ["data/bench/heldout.json"]},
                    headers=h("lead"))
    assert sealed.status_code == 409 and "sealed" in sealed.json()["detail"]
    cid = c.post("/v1/loop-c/candidates", json=body, headers=h("lead")).json()["candidate_id"]
    assert c.post(f"/v1/loop-c/candidates/{cid}:shadow", headers=h("lead")).status_code == 403
    assert c.post("/v1/loop-c/candidates/nope:shadow", headers=h("owner")).status_code == 404
    assert c.post(f"/v1/loop-c/candidates/{cid}:evaluate", headers=h("owner")).status_code == 409  # shadow first
    c.post(f"/v1/loop-c/candidates/{cid}:shadow", headers=h("owner"))
    assert c.post(f"/v1/loop-c/candidates/{cid}:shadow-results", json={"runs": 0}, headers=h("svc")).status_code == 422
    c.post(f"/v1/loop-c/candidates/{cid}:shadow-results", json={"runs": 1}, headers=h("svc"))
    r = c.post(f"/v1/loop-c/candidates/{cid}:evaluate", headers=h("owner"))
    assert r.status_code == 409 and "not enough shadow runs" in r.json()["detail"]
    assert client(None).post("/v1/loop-c/candidates", json=body, headers=h("lead")).status_code == 503


def test_unconfigured_heldout_refuses_evaluation_fail_closed() -> None:
    c = client(loop(UnconfiguredHeldoutEvaluator()))
    cid = c.post("/v1/loop-c/candidates", json={"kind": "prompt", "target": "prompt:qa", "payload": {"text": "x"}},
                 headers=h("lead")).json()["candidate_id"]
    c.post(f"/v1/loop-c/candidates/{cid}:shadow", headers=h("owner"))
    c.post(f"/v1/loop-c/candidates/{cid}:shadow-results", json={"runs": 5}, headers=h("svc"))
    r = c.post(f"/v1/loop-c/candidates/{cid}:evaluate", headers=h("owner"))
    assert r.status_code == 409 and "no sealed held-out evaluator" in r.json()["detail"]


def test_heldout_default_is_sealed_when_the_split_secret_is_provisioned() -> None:
    from msn_ai.evaluation.heldout import SealedHeldoutEvaluator, heldout_evaluator_from_env

    salt = "s" * 24
    assert isinstance(heldout_evaluator_from_env(Settings(), {"MSN_LOOP_C_HELDOUT_SALT": salt}), SealedHeldoutEvaluator)
    assert isinstance(heldout_evaluator_from_env(Settings(), {}), UnconfiguredHeldoutEvaluator)
    off = heldout_evaluator_from_env(Settings(), {"MSN_LOOP_C_HELDOUT_SALT": salt, "MSN_LOOP_C_HELDOUT": "off"})
    assert isinstance(off, UnconfiguredHeldoutEvaluator)


# --------------------------------------------------------------------------------------------- adopted payloads
def test_adopted_skill_lessons_and_role_prompt_reach_agents_and_roll_back() -> None:
    lc = loop()
    adoptions = LoopCAdoptions(lc, ttl_s=0)
    reg = SkillRegistry(InMemorySkillStore(), overlays=adoptions)
    sources = SkillContextSources(BuiltinContextSources(), reg)
    actor = MemoryActor(tenant_id=T, project_id="p1", principal="agent:developer", role=AgentRole.DEVELOPER)
    skill = reg.skills_for_role(T, AgentRole.DEVELOPER)[0]
    assert "+lc" not in skill.version
    c = client(lc, adoptions=adoptions)
    lesson = "## Lessons\n- Always paginate with a stable sort key."
    adopt_via_http(c, "skill", f"skill:{skill.skill_id}", {"skill_id": skill.skill_id, "append_markdown": lesson},
                   [f"agents/skills/{skill.skill_id}.md"])
    got = next(v for v in reg.skills_for_role(T, AgentRole.DEVELOPER) if v.skill_id == skill.skill_id)
    assert got.body.endswith(lesson) and got.version == f"{skill.version}+lc1"
    assert reg.skills_for_role("other-tenant", AgentRole.DEVELOPER)[0].version == skill.version  # tenant-scoped
    adopt_via_http(c, "prompt", "prompt:developer", {"append_markdown": "Write the failing test before the fix."})
    bundle = sources.collect(actor=actor, role=AgentRole.DEVELOPER, contract={})
    doc = bundle.role[-1]
    assert (doc.ref, doc.version, doc.trust.value) == ("loopc://prompt/developer", "lc1", "approved")
    act = c.get("/v1/loop-c/active", params={"target": "prompt:developer"}, headers=h("member")).json()
    assert act["found"] and act["version"] == 1 and act["kind"] == "prompt"
    # rollback → baseline again on the next read
    assert c.post("/v1/loop-c/rollback", json={"target": "prompt:developer"}, headers=h("admin")).status_code == 200
    assert sources.collect(actor=actor, role=AgentRole.DEVELOPER, contract={}).role[-1].ref.startswith("role://")
    assert not c.get("/v1/loop-c/active", params={"target": "prompt:developer"}, headers=h("member")).json()["found"]


def test_learned_skill_activates_only_after_loop_c_adoption() -> None:
    lc = loop()
    reg = SkillRegistry(InMemorySkillStore(), adoption_check=loop_c_adoption_check(lc))
    lead, admin = Actor(T, "user:lead", frozenset({"lead"})), Actor(T, "user:admin", frozenset({"admin"}))
    v = reg.create_version(lead, NewSkillVersion(skill_id="playbook/flaky-db", title="Flaky DB", summary="isolate",
                                                 body="Use a transaction per test.",
                                                 change_note=f"{LEARNED_MARKER}proposal=sp_1"))
    with pytest.raises(SkillError, match="Loop C"):
        reg.activate(admin, v.skill_id, v.version)
    adopt_via_http(client(lc), "skill", "skill:playbook/flaky-db", {"skill_id": v.skill_id, "version": v.version},
                   ["agents/skills/playbook/flaky-db.md"])
    assert reg.activate(admin, v.skill_id, v.version).status == "active"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture
def adoption_stub() -> Iterator[tuple[Any, LoopC]]:
    lc = loop()
    port = free_port()
    server = build_server([adoption_grpc.register], SimpleNamespace(loop_c=lc, adoptions=LoopCAdoptions(lc, ttl_s=0)),
                          port)
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    try:
        yield ai_pb2_grpc.AdoptionServiceStub(ch), lc
    finally:
        ch.close()
        server.stop(None)


def test_router_weights_are_readable_over_grpc_only_once_adopted(adoption_stub: Any) -> None:
    stub, lc = adoption_stub
    sc = common_pb2.TenantScope(tenant_id=T, principal="service:harness")
    req = ai_pb2.ActiveAdoptionRequest(scope=sc, target="router_weights:default")
    assert not stub.GetActive(req).found
    weights = {"weights": {"fast": 0.2, "balanced": 0.5, "frontier": 0.3}}
    c = client(lc)
    cid = c.post("/v1/loop-c/candidates", json={"kind": "router_weights", "target": "router_weights:default",
                                                "payload": weights}, headers=h("lead")).json()["candidate_id"]
    assert not stub.GetActive(req).found  # proposed ≠ adopted
    c.post(f"/v1/loop-c/candidates/{cid}:shadow", headers=h("owner"))
    c.post(f"/v1/loop-c/candidates/{cid}:shadow-results", json={"runs": 3}, headers=h("svc"))
    c.post(f"/v1/loop-c/candidates/{cid}:evaluate", headers=h("owner"))
    c.post(f"/v1/loop-c/candidates/{cid}:approve", json={}, headers=h("owner"))
    c.post(f"/v1/loop-c/candidates/{cid}:adopt", headers=h("admin"))
    got = stub.GetActive(req)
    assert got.found and got.version == 1 and got.kind == "router_weights" and got.candidate_id == cid
    assert dict(got.payload["weights"]) == {"fast": 0.2, "balanced": 0.5, "frontier": 0.3}
    assert LoopCAdoptions(lc).router_weights(T) == weights["weights"]
    other = ai_pb2.ActiveAdoptionRequest(scope=common_pb2.TenantScope(tenant_id="t_other"), target="router_weights:default")
    assert not stub.GetActive(other).found  # tenant isolation
    with pytest.raises(grpc.RpcError) as e:
        stub.GetActive(ai_pb2.ActiveAdoptionRequest(scope=sc, target=""))
    assert e.value.code() == grpc.StatusCode.INVALID_ARGUMENT


def test_adoptions_cache_and_failure_fall_back_to_baseline() -> None:
    lc = loop()
    now = [0.0]
    a = LoopCAdoptions(lc, ttl_s=30, clock=lambda: now[0])
    assert a.active(T, "prompt:qa") is None
    c = client(lc)
    adopt_via_http(c, "prompt", "prompt:qa", {"text": "Check every AC."})
    assert a.active(T, "prompt:qa") is None  # cached miss within the TTL
    now[0] = 31.0
    assert a.prompt_appendix(T, "qa") == (1, "Check every AC.")

    class Down:
        def adoptions(self, *_: Any) -> Any:
            raise RuntimeError("db down")

    assert LoopCAdoptions(SimpleNamespace(store=Down())).active(T, "x") is None
    bad = loop()
    adopt_via_http(client(bad), "memory_profile", "memory_profile:developer.feature", {"profile": {"name": "nope"}},
                   ["data/memory-profiles/developer.feature@9.json"])
    assert LoopCAdoptions(bad).memory_profile(T, "developer.feature") is None  # invalid payload → baseline


# --------------------------------------------------------------------------------------------- DSPy proposal path
def _salt_with_train_examples() -> str:
    from msn_ai.evaluation.dspy_opt import bench_trainset

    for n in range(200):
        salt = f"test-salt-{n:04d}-xxxxxxxx"
        if bench_trainset(split_catalog(salt)):
            return salt
    raise AssertionError("no salt yields a train split with clarification examples")


def test_learning_to_loop_c_runs_the_dspy_hook_when_enabled() -> None:
    from dspy.utils.dummies import DummyLM

    from msn_ai.learning.dspy_bridge import default_hooks

    lc = loop()
    f = make_learning_fx(InMemoryMemoryStore())
    mid = validate_and_approve(f, write_record(f, f.actor("backend"), auth_lesson()).memory_id).memory_id
    split = split_catalog(_salt_with_train_examples())

    def hooks(loop_c: LoopC, tenant: str, targets: Any) -> list[Any]:
        return default_hooks(loop_c, tenant, split=split, targets=targets,
                             lm=DummyLM([{"question": "Which endpoint is affected?"}] * 50))

    def auth(x_user: str = Header(default="")) -> Principal:
        who, roles = USERS[x_user]
        return Principal(f.tenant, who, frozenset(roles))

    for enabled in (False, True):
        d = SimpleNamespace(memory_manager=f.m, loop_c=lc, settings=Settings(loop_c_dspy_optimize=enabled),
                            dspy_hooks=hooks)
        app = FastAPI()
        mount_learning(app, d, auth)
        mount_loop_c_lifecycle(app, d, auth)
        c = TestClient(app)
        r = c.post(f"/v1/learning/{mid}:to-loop-c", json={"includeProfile": False, "includeSkill": False},
                   headers=h("lead"))
        assert r.status_code == 201, r.text
        kinds = [x["kind"] for x in r.json()["candidates"]]
        assert ("dspy_program" in kinds) is enabled
        if enabled:
            cand = next(x for x in r.json()["candidates"] if x["kind"] == "dspy_program")
            assert cand["target"] == "product.clarify" and cand["state"] == "proposed"
            assert split.leaked(cand["payload"]["trainsetTaskIds"]) == 0  # train split only
            assert c.post("/v1/loop-c/dspy:optimize", json={}, headers=h("lead")).status_code == 201
        else:
            assert c.post("/v1/loop-c/dspy:optimize", json={}, headers=h("lead")).status_code == 503


def test_dspy_without_split_secret_is_skipped(monkeypatch: pytest.MonkeyPatch) -> None:
    from msn_ai.learning.dspy_bridge import run_dspy_optimization

    monkeypatch.delenv("MSN_LOOP_C_HELDOUT_SALT", raising=False)
    cands, skipped = run_dspy_optimization(SimpleNamespace(), loop(), T, "user:lead")
    assert cands == [] and "MSN_LOOP_C_HELDOUT_SALT" in skipped[0]
