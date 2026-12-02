"""`mount_learning` HTTP surface (FastAPI TestClient, InMemory store, FakeLLM)."""
from __future__ import annotations

import json
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import FastAPI, Header, HTTPException
from fastapi.testclient import TestClient
from lfx import auth_lesson, make_learning_fx
from memfx import Fx

from msn_ai.core.llm import FakeLLM
from msn_ai.evaluation.loop_c import InMemoryLoopCStore, LoopC, LoopCRefused
from msn_ai.http_api import Principal
from msn_ai.learning.http import mount_learning
from msn_ai.memory import InMemoryMemoryStore, LifecycleStatus
from msn_ai.memory.store.types import UnitFilter
from msn_ai.memory.types import MemoryDomain
from msn_ai.verification.store import InMemoryAttributionStore
from msn_ai.verification.types import AttributionRecord, FailureClass, RecoveryKind, RecoveryPlan

USERS = {"lead": ("user:lead", {"lead"}), "member": ("user:dev", {"member"}), "viewer": ("user:v", {"viewer"}),
         "admin": ("user:admin", {"admin"})}


class _NoEval:
    def evaluate(self, candidate: Any) -> Any:
        raise LoopCRefused("not used")


def _client(f: Fx, **deps: Any) -> TestClient:
    def auth(x_user: str = Header(default="")) -> Principal:
        if x_user not in USERS:
            raise HTTPException(401, "authentication required")
        who, roles = USERS[x_user]
        return Principal(f.tenant, who, frozenset(roles))

    app = FastAPI()
    mount_learning(app, SimpleNamespace(memory_manager=f.m, **deps), auth)
    return TestClient(app)


def _h(user: str) -> dict[str, str]:
    return {"x-user": user}


@pytest.fixture
def f() -> Fx:
    return make_learning_fx(InMemoryMemoryStore())


def test_create_list_get_and_rbac(f: Fx) -> None:
    c = _client(f)
    rec = auth_lesson().model_dump(mode="json", exclude_none=True)
    rec["applicableRoles"] = rec.pop("applicable_roles")  # camelCase record keys are accepted too
    assert c.post("/v1/learning", json={"record": rec, "evidenceIds": ["ev_1"]}, headers=_h("viewer")).status_code == 403
    assert c.post("/v1/learning", json={"record": rec, "evidenceIds": []}, headers=_h("member")).status_code == 422
    assert c.post("/v1/learning", json={"record": {**rec, "learningKind": "nope"}, "evidenceIds": ["e"]},
                  headers=_h("member")).status_code == 400
    r = c.post("/v1/learning", json={"record": rec, "projectId": "p_main", "evidenceIds": ["ev_1"],
                                     "status": "observed"}, headers=_h("member"))
    assert r.status_code == 201, r.text
    body = r.json()
    assert (body["lifecycleStatus"], body["learningKind"], body["learningId"], body["applicableRoles"]) == (
        "observed", "failure", "LEARN-001", ["backend"])
    assert body["record"]["failureType"] == "CODE_LOGIC" and body["evidence"][0]["sourceKind"] == "human_review"
    mid = body["memoryId"]
    lst = c.get("/v1/learning", params={"kind": "failure", "role": "backend"}, headers=_h("member")).json()["items"]
    assert [i["memoryId"] for i in lst] == [mid]
    assert c.get("/v1/learning", params={"role": "product"}, headers=_h("member")).json()["items"] == []
    assert c.get("/v1/learning", params={"scope": "tenant"}, headers=_h("member")).json()["items"] == []
    assert c.get("/v1/learning", params={"status": "bogus"}, headers=_h("member")).status_code == 400
    assert c.get(f"/v1/learning/{mid}", headers=_h("member")).json()["record"]["lesson"].startswith("Every backend")
    assert c.get("/v1/learning/mem_nope", headers=_h("member")).status_code == 404
    assert c.get("/v1/learning", headers=_h("viewer")).status_code == 403


def test_propose_promote_effectiveness_and_loop_c(f: Fx) -> None:
    attributions = InMemoryAttributionStore()
    attributions.save(AttributionRecord(
        attribution_id="fa_9", tenant_id=f.tenant, task_id="T-9", attempt=1, cls=FailureClass.CODE_LOGIC,
        confidence=0.9, decided_by="rule", root_cause="no authorization check", root_cause_key="authz",
        signature="expected 403 got 200", evidence_ids=["ev_run_9"],
        recovery_plan=RecoveryPlan(kind=RecoveryKind.REPAIR_CODE, instructions="add the check"),
        created_at="2026-03-01T00:00:00.000Z"))
    llm = FakeLLM(default=json.dumps({"title": "Endpoint without authorization check", "lesson":
                                      "Endpoints serving tenant data verify ownership and role first",
                                      "applicable_roles": ["backend"], "prevention": "negative authz tests"}))
    lc = LoopC(InMemoryLoopCStore(), _NoEval(), owners={"*": {"*"}}, clock=lambda: datetime(2026, 3, 1, tzinfo=UTC))
    c = _client(f, attribution_store=attributions, llm=llm)
    assert c.post("/v1/learning:propose", json={}, headers=_h("member")).status_code == 400
    assert c.post("/v1/learning:propose", json={"attributionId": "fa_x"}, headers=_h("member")).status_code == 404
    r = c.post("/v1/learning:propose", json={"attributionId": "fa_9", "projectId": "p_main"}, headers=_h("member"))
    assert r.status_code == 201, r.text
    p = r.json()
    assert p["usedLlm"] and p["lifecycleStatus"] == "candidate" and p["injectionMode"] == "shadow"
    assert "llm_proposed" in p["flags"] and p["applicableRoles"] == ["backend"]
    fb = c.post("/v1/learning:propose", json={"failure": {"cls": "ENV", "rootCause": "docker daemon down",
                                                          "evidenceIds": ["ev_env"]}, "role": "devops"},
                headers=_h("member"))
    assert fb.status_code == 201 and fb.json()["usedLlm"]  # FakeLLM default reply is reused; still a candidate

    # human validation + approval via the memory API, then promotion + Loop C
    mid = p["memoryId"]
    f.m.transition(f.human(), mid, "validated", ["review:9"], "ok")
    f.m.transition(f.human(), mid, "approved", reason="ok")
    assert c.post(f"/v1/learning/{mid}:promote-scope", json={"reason": "share"}, headers=_h("member")).status_code == 403
    assert c.post(f"/v1/learning/{mid}:to-loop-c", headers=_h("lead")).status_code == 503  # Loop C not configured
    lc_client = _client(f, loop_c=lc)
    r = lc_client.post(f"/v1/learning/{mid}:to-loop-c", json={"includeProfile": False}, headers=_h("lead"))
    assert r.status_code == 201, r.text
    out = r.json()
    assert out["candidates"] and all(x["kind"] == "skill" for x in out["candidates"])
    assert out["evaluationCase"]["heldoutAdmission"] == "requires_curator"
    cand = f.m.store.query(f.tenant, UnitFilter(domains=[MemoryDomain.LEARNING],
                                                statuses=[LifecycleStatus.CANDIDATE]))
    assert lc_client.post(f"/v1/learning/{cand[0].memory_id}:to-loop-c", headers=_h("lead")).status_code == 409

    r = c.post(f"/v1/learning/{mid}:promote-scope", json={"reason": "share", "toScope": "global_msn"},
               headers=_h("lead"))
    assert r.status_code == 403
    r = c.post(f"/v1/learning/{mid}:promote-scope", json={"reason": "share"}, headers=_h("lead"))  # no paths: clean
    assert r.status_code == 201, r.text
    assert r.json()["scope"] == "tenant" and r.json()["lifecycleStatus"] == "validated"

    eff = c.get("/v1/learning/effectiveness", headers=_h("member"))
    assert eff.status_code == 200 and eff.json() == {"items": []}
    assert c.post("/v1/learning:flag-ineffective", json={}, headers=_h("member")).status_code == 403
    assert c.post("/v1/learning:flag-ineffective", json={"minInjections": 1}, headers=_h("admin")).json() == {
        "disputed": []}


def test_promote_scope_leak_returns_findings(f: Fx) -> None:
    c = _client(f)
    rec = auth_lesson().model_dump(mode="json", exclude_none=True)
    mid = c.post("/v1/learning", json={"record": rec, "projectId": "p_main", "evidenceIds": ["ev_1"]},
                 headers=_h("member")).json()["memoryId"]
    f.m.transition(f.human(), mid, "validated", reason="ok")
    r = c.post(f"/v1/learning/{mid}:promote-scope", json={"reason": "share"}, headers=_h("lead"))
    assert r.status_code == 422 and r.json()["title"] == "PROJECT_LEAKAGE"
    assert {x["type"] for x in r.json()["findings"]} == {"path"}
    r = c.post(f"/v1/learning/{mid}:promote-scope", json={"reason": "share", "redactedText": "Backend API endpoints "
                                                          "need an authorization check."}, headers=_h("lead"))
    assert r.status_code == 201 and r.json()["projectId"] is None
