# ruff: noqa: F811 - pytest fixtures imported from kbfx are re-bound as test parameters
from __future__ import annotations

import base64
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import FastAPI, Header, HTTPException
from fastapi.testclient import TestClient
from kbfx import new_tenant, pg_pool  # noqa: F401 - pytest fixtures (see kbfx.py)

from msn_ai.http_api import Principal
from msn_ai.knowledge.kb.http import mount_knowledge


def make_client(deps: Any, tenant: str) -> TestClient:
    users = {"viewer": ("user:vic", {"viewer"}), "member": ("user:mia", {"member"}),
             "lead": ("user:leo", {"lead"}), "admin": ("user:ada", {"admin"}),
             "agent": ("agent:architect", {"lead"})}

    def auth(authorization: str = Header(default="")) -> Principal:
        who = authorization.removeprefix("Bearer ")
        if who not in users:
            raise HTTPException(401, "authentication required")
        name, roles = users[who]
        return Principal(tenant, name, frozenset(roles))

    app = FastAPI()
    mount_knowledge(app, deps, auth)
    return TestClient(app)


def h(who: str) -> dict[str, str]:
    return {"authorization": f"Bearer {who}"}


@pytest.fixture(params=["memory", pytest.param("postgres", marks=pytest.mark.integration)])
def client(request: pytest.FixtureRequest, new_tenant: Callable[[], str]) -> TestClient:
    tenant = new_tenant()
    if request.param == "memory":
        from msn_ai.knowledge.kb.items import InMemoryItemStore

        deps = SimpleNamespace(knowledge_items=InMemoryItemStore())
    else:
        from msn_ai.memory.embedding import HashingEmbedder

        deps = SimpleNamespace(knowledge_pool=request.getfixturevalue("pg_pool"),
                               knowledge_embedder=HashingEmbedder(256))
    return make_client(deps, tenant)


def test_item_lifecycle_and_rbac(client: TestClient) -> None:
    body = {"itemType": "test_case", "itemKey": "TC-001", "title": "Book a slot", "projectId": "p1",
            "content": {"title": "Book a slot", "acRefs": ["AC-1"], "steps": [{"action": "open", "expected": "ok"}],
                        "linkedRequirementIds": ["FR-1"]}}
    assert client.post("/v1/knowledge/items", json=body, headers=h("viewer")).status_code == 403
    assert client.post("/v1/knowledge/items", json=body).status_code == 401
    r = client.post("/v1/knowledge/items", json=body, headers=h("member"))
    assert r.status_code == 201, r.text
    it = r.json()
    iid = it["itemId"]
    assert it["kb"] == "project" and it["sdlcDomain"] == "testing" and it["ref"] == f"ki:{iid}"
    assert it["currentVersionDetail"]["content"]["ac_refs"] == ["AC-1"]  # content stored snake_case
    assert client.post("/v1/knowledge/items", json=body, headers=h("member")).status_code == 409
    bad = {**body, "itemKey": "TC-002", "content": {"steps": []}}
    assert client.post("/v1/knowledge/items", json=bad, headers=h("member")).status_code == 400

    v = client.post(f"/v1/knowledge/items/{iid}/versions", headers=h("member"),
                    json={"content": {"title": "Book a slot", "priority": "high"}, "changeNote": "prio"})
    assert v.status_code == 201 and v.json()["version"]["version"] == 2
    assert client.post(f"/v1/knowledge/items/{iid}:approve", headers=h("member")).status_code == 403
    assert client.post(f"/v1/knowledge/items/{iid}:approve", headers=h("agent")).status_code == 403  # agent principal
    a = client.post(f"/v1/knowledge/items/{iid}:approve", headers=h("lead"), json={"version": 2})
    assert a.status_code == 200 and a.json()["status"] == "approved" and a.json()["approvedVersion"] == 2

    g = client.get(f"/v1/knowledge/items/{iid}", headers=h("viewer")).json()
    assert [x["version"] for x in g["versions"]] == [1, 2] and g["item"]["approvedBy"] == "user:leo"
    lst = client.get("/v1/knowledge/items", params={"projectId": "p1", "domain": "testing"}, headers=h("viewer"))
    assert [x["itemId"] for x in lst.json()["items"]] == [iid]
    assert client.get("/v1/knowledge/items", params={"domain": "nope"}, headers=h("viewer")).status_code == 400
    assert client.get("/v1/knowledge/items/ki_missing", headers=h("viewer")).status_code == 404
    assert client.post(f"/v1/knowledge/items/{iid}:retire", headers=h("lead")).json()["status"] == "retired"
    assert client.post(f"/v1/knowledge/items/{iid}:retire", headers=h("lead")).status_code == 409


def test_relations_traverse_sources_search_access_catalog(client: TestClient) -> None:
    for f, t in (("wi:W1", "spec:S1"), ("spec:S1", "req:R1")):
        r = client.post("/v1/knowledge/relations", headers=h("member"),
                        json={"fromRef": f, "toRef": t, "relation": "decomposed_into"})
        assert r.status_code == 201, r.text
    assert client.post("/v1/knowledge/relations", headers=h("member"),
                       json={"fromRef": "wi:W1", "toRef": "no-scheme", "relation": "decomposed_into"}).status_code == 400
    tr = client.get("/v1/knowledge/relations:traverse", params={"ref": "wi:W1", "depth": 3}, headers=h("viewer"))
    assert tr.json()["items"] == [{"ref": "spec:S1", "depth": 1}, {"ref": "req:R1", "depth": 2}]
    assert len(client.get("/v1/knowledge/relations", params={"ref": "spec:S1"}, headers=h("viewer")).json()["items"]) == 2
    d = client.delete("/v1/knowledge/relations", params={"fromRef": "spec:S1", "toRef": "req:R1",
                                                         "relation": "decomposed_into"}, headers=h("member"))
    assert d.json() == {"removed": True}

    doc = b"# Refunds\n\nRefunds are allowed within 30 days of purchase."
    src = {"title": "Refund policy", "sdlcDomain": "business", "projectId": "p1", "contentType": "text/markdown",
           "contentBase64": base64.b64encode(doc).decode()}
    s = client.post("/v1/knowledge/sources", json=src, headers=h("member"))
    assert s.status_code == 201, s.text
    sj = s.json()
    assert sj["source"]["status"] == "indexed" and sj["source"]["chunkCount"] == 1 and sj["unchanged"] is False
    assert client.post("/v1/knowledge/sources", json=src, headers=h("member")).json()["unchanged"] is True
    assert client.post("/v1/knowledge/sources", json={**src, "contentBase64": "!!"},
                       headers=h("member")).status_code == 400
    assert client.get("/v1/knowledge/sources", params={"projectId": "p1"}, headers=h("viewer")).json()["items"][0][
        "title"] == "Refund policy"

    ba = client.get("/v1/knowledge/search", params={"role": "ba", "q": "refund 30 days", "projectId": "p1"},
                    headers=h("viewer")).json()
    assert "business" in ba["readableDomains"]
    assert ba["snippets"] and ba["snippets"][0]["ref"].startswith("ks://") and ba["snippets"][0]["sdlcDomain"] == "business"
    qa = client.get("/v1/knowledge/search", params={"role": "qa", "q": "refund", "projectId": "p1"},
                    headers=h("viewer")).json()
    assert qa["snippets"] == []  # QA cannot read business knowledge

    assert client.get("/v1/knowledge/access/qa", headers=h("viewer")).json()["source"] == "default"
    assert client.put("/v1/knowledge/access/qa", json={"reads": ["business"]}, headers=h("lead")).status_code == 403
    put = client.put("/v1/knowledge/access/qa", json={"reads": ["business", "testing"], "writes": ["testing"]},
                     headers=h("admin"))
    assert put.json() == {"role": "qa", "reads": ["business", "testing"], "writes": ["testing"], "source": "tenant"}
    qa2 = client.get("/v1/knowledge/search", params={"role": "qa", "q": "refund", "projectId": "p1"},
                     headers=h("viewer")).json()
    assert qa2["snippets"], "override grants QA the business domain"
    assert client.put("/v1/knowledge/access/qa", json={}, headers=h("admin")).json()["source"] == "default"
    assert client.get("/v1/knowledge/access/Bad-Role", headers=h("viewer")).status_code == 400

    doms = client.get("/v1/knowledge/domains", headers=h("viewer")).json()
    assert [x["domainId"] for x in doms["items"]][:3] == ["business", "requirement", "product"]
    cat = client.get("/v1/knowledge/catalog", params={"projectId": "p1"}, headers=h("viewer")).json()["items"]
    assert any(x["ref"] == f"ks:{sj['source']['sourceId']}" and x["kind"] == "source:document" for x in cat)
    assert client.get("/v1/knowledge/catalog", params={"kb": "nope"}, headers=h("viewer")).status_code == 400


def test_platform_ingest_contract(client: TestClient) -> None:
    """The platform (src/knowledge/ai.client.ts) sends sourceId + blobSha256 + accessRoles and reads flat fields."""
    import hashlib

    doc = b"Runbook: restart the worker with `make restart`."
    body = {"sourceId": "ks_platform_1", "title": "Worker runbook", "kb": "project", "sdlcDomain": "operational",
            "projectId": "p1", "contentType": "text/plain", "contentBase64": base64.b64encode(doc).decode(),
            "blobSha256": hashlib.sha256(doc).hexdigest(), "accessRoles": []}
    r = client.post("/v1/knowledge/sources", json=body, headers=h("member"))
    assert r.status_code == 201, r.text
    j = r.json()
    assert j["sourceId"] == "ks_platform_1" and j["status"] == "indexed" and j["chunkCount"] >= 1
    assert j["extractor"] and j["error"] is None
    bad = client.post("/v1/knowledge/sources", json={**body, "blobSha256": "0" * 64}, headers=h("member"))
    assert bad.status_code == 400 and "blobSha256" in bad.text
