"""HTTP memory admin API (msn_ai.http_api): read RBAC, classification clearance, filters pushed into the store query,
400 on unknown filter values, metrics from MemoryEvaluator."""
from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from memfx import Fx, retrieve_as, seed_approved, seed_as_human
from msn_ai.http_api import create_app

TOKENS = {"admin": "tok-admin", "viewer": "tok-viewer", "member": "tok-member", "auditor": "tok-auditor"}


@pytest.fixture
def api(fx: Fx, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, Fx]:
    monkeypatch.setenv("MSN_ENV", "test")
    monkeypatch.setenv("MSN_AUTH_DEV_TOKENS", ",".join(f"{t}={fx.tenant}:u_{r}:{r}" for r, t in TOKENS.items()))
    return TestClient(create_app(SimpleNamespace(memory_manager=fx.m))), fx


def h(role: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {TOKENS[role]}"}


def _seed(fx: Fx) -> dict[str, Any]:
    return {
        "internal": seed_as_human(fx, domain="repository", subject="build.tool", content={"value": "pnpm"},
                                  text="the build uses pnpm workspaces", classification="internal"),
        "confidential": seed_as_human(fx, domain="repository", subject="deploy.key.location",
                                      content={"value": "vault"}, text="deploy keys live in vault",
                                      classification="confidential"),
        "restricted": seed_as_human(fx, domain="repository", subject="payroll.db",
                                    content={"value": "db-7"}, text="payroll database host", classification="restricted"),
    }


def test_viewer_cannot_read_memory(api: tuple[TestClient, Fx]) -> None:
    c, fx = api
    u = _seed(fx)["internal"]
    assert c.get("/v1/memory", headers=h("viewer")).status_code == 403
    assert c.get(f"/v1/memory/{u.memory_id}:explain", headers=h("viewer")).status_code == 403
    assert c.get("/v1/memory/metrics", headers=h("viewer")).status_code == 403
    assert c.get("/v1/memory", headers=h("auditor")).status_code == 200
    assert c.get("/v1/memory").status_code == 401


def test_search_filters_by_clearance_and_query_and_limit(api: tuple[TestClient, Fx]) -> None:
    c, fx = api
    s = _seed(fx)
    items = c.get("/v1/memory", headers=h("member")).json()["items"]
    ids = {i["memoryId"] for i in items}
    assert s["internal"].memory_id in ids and s["confidential"].memory_id in ids
    assert s["restricted"].memory_id not in ids  # above every mapped role's clearance
    got = c.get("/v1/memory", params={"q": "VAULT"}, headers=h("member")).json()["items"]
    assert [i["memoryId"] for i in got] == [s["confidential"].memory_id]  # case-insensitive, subject or text
    assert c.get("/v1/memory", params={"q": "payroll"}, headers=h("admin")).json()["items"] == []
    assert len(c.get("/v1/memory", params={"limit": 1}, headers=h("member")).json()["items"]) == 1


def test_explain_hides_units_above_clearance(api: tuple[TestClient, Fx]) -> None:
    c, fx = api
    s = _seed(fx)
    ok = c.get(f"/v1/memory/{s['confidential'].memory_id}:explain", headers=h("member"))
    assert ok.status_code == 200 and ok.json()["memory"]["text"] == "deploy keys live in vault"
    hidden = c.get(f"/v1/memory/{s['restricted'].memory_id}:explain", headers=h("admin"))
    assert hidden.status_code == 404  # same answer as a missing id: no existence leak


@pytest.mark.parametrize("params", [{"status": "deprecated"}, {"status": "forgotten"}, {"domain": "nope"}])
def test_unknown_filter_value_is_400(api: tuple[TestClient, Fx], params: dict[str, str]) -> None:
    c, _ = api
    r = c.get("/v1/memory", params=params, headers=h("member"))
    assert r.status_code == 400 and "invalid filter" in r.json()["detail"]


@pytest.mark.parametrize("status", ["candidate", "observed", "validated", "approved", "superseded", "rejected", "retired"])
def test_every_lifecycle_status_is_accepted(api: tuple[TestClient, Fx], status: str) -> None:
    c, _ = api
    assert c.get("/v1/memory", params={"status": status}, headers=h("member")).status_code == 200


def test_metrics_come_from_the_evaluator(api: tuple[TestClient, Fx]) -> None:
    c, fx = api
    empty = c.get("/v1/memory/metrics", headers=h("member")).json()
    assert empty == {"precisionAtK": None, "accuracy": None, "staleness": None, "utility": None,
                     "isolationViolations": 0}
    seed_approved(fx, domain="failure", subject="TypeError in auth", content={"fix": "null check"},
                  text="TypeError in auth middleware fixed by null check")
    retrieve_as(fx, "developer", "developer.bugfix@3", query="TypeError auth middleware")
    m = c.get("/v1/memory/metrics", headers=h("member")).json()
    assert m["staleness"] == 0.0 and m["isolationViolations"] == 0 and m["accuracy"] is None
