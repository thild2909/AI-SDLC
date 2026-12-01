"""HTTP auth of the AI service: dev tokens, service token, platform-issued credentials resolved via the platform's
`/v1/auth/me` (cached, fail-closed), and the platform's role implication."""
from __future__ import annotations

from typing import Any

import pytest

from msn_ai.http_api import PlatformAuth, Principal, create_app, expand_roles


def test_role_implication_matches_platform() -> None:
    assert expand_roles({"admin"}) == {"admin", "lead", "member", "approver"}
    assert expand_roles({"lead"}) == {"lead", "member"}
    assert "auditor" in expand_roles({"platform-admin"}) and "approver" not in expand_roles({"lead"})
    assert Principal("t", "user:x", frozenset({"admin"})).roles >= {"lead", "member"}


class FakePlatform:
    def __init__(self) -> None:
        self.calls = 0
        self.users: dict[str, tuple[int, dict[str, Any]]] = {}
        self.down = False

    def __call__(self, url: str, token: str) -> tuple[int, dict[str, Any]]:
        assert url.endswith("/v1/auth/me")
        self.calls += 1
        if self.down:
            raise ConnectionError("refused")
        return self.users.get(token, (401, {"detail": "invalid session"}))


@pytest.fixture
def platform() -> FakePlatform:
    p = FakePlatform()
    p.users["msnses.sess-admin"] = (200, {"tenantId": "t1", "userId": "usr_1", "subject": "usr_1", "roles": ["admin"]})
    p.users["msnses.sess-viewer"] = (200, {"tenantId": "t1", "userId": "usr_2", "subject": "usr_2", "roles": ["viewer"]})
    p.users["msnses.sess-pa"] = (200, {"tenantId": "t1", "userId": "usr_3", "subject": "usr_3", "roles": ["platform-admin"]})
    p.users["msnses.broken"] = (503, {})
    return p


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch, platform: FakePlatform) -> Any:
    from fastapi.testclient import TestClient

    from msn_ai.agents.skills import InMemorySkillStore, SkillRegistry

    monkeypatch.setenv("MSN_ENV", "prod")  # dev tokens are ignored outside local/dev/test
    monkeypatch.setenv("MSN_AUTH_DEV_TOKENS", "dev=t1:dev:admin")
    monkeypatch.setenv("MSN_SERVICE_TOKEN", "svc-secret-token")

    class Deps:
        memory_manager = None
        skill_registry = SkillRegistry(InMemorySkillStore(), four_eyes=True)
        platform_auth = PlatformAuth("http://platform", ttl_s=60, get=platform)

    return TestClient(create_app(Deps()))


def _h(tok: str, **extra: str) -> dict[str, str]:
    return {"authorization": f"Bearer {tok}", **extra}


def test_platform_sessions_resolve_tenant_user_and_roles(client: Any, platform: FakePlatform) -> None:
    assert client.get("/v1/agents/roles", headers=_h("msnses.sess-admin")).status_code == 200
    assert client.get("/v1/agents/roles", headers=_h("msnses.sess-admin")).status_code == 200
    assert platform.calls == 1  # cached
    # viewer: authenticated but not a reader of tenant know-how
    assert client.get("/v1/skills", headers=_h("msnses.sess-viewer")).status_code == 403
    # implication: admin ⊃ lead may author; platform-admin may activate (four-eyes: someone else authored it)
    body = {"skillId": "house-style", "title": "House style", "summary": "Follow the house style guide."}
    created = client.post("/v1/skills", json=body, headers=_h("msnses.sess-admin"))
    assert created.status_code == 201 and created.json()["createdBy"] == "user:usr_1"
    ref = {"skillId": "house-style", "version": "1.0.0"}
    assert client.post("/v1/skills:activate", json=ref, headers=_h("msnses.sess-admin")).status_code == 403  # own draft
    assert client.post("/v1/skills:activate", json=ref, headers=_h("msnses.sess-pa")).json()["status"] == "active"


def test_unknown_revoked_and_unreachable(client: Any, platform: FakePlatform) -> None:
    assert client.get("/v1/skills").status_code == 401
    assert client.get("/v1/skills", headers=_h("msnses.revoked")).status_code == 401
    assert client.get("/v1/skills", headers=_h("msnses.broken")).status_code == 503
    platform.down = True
    assert client.get("/v1/skills", headers=_h("msnses.other")).status_code == 503  # fail closed, not 200 / not cached
    platform.down = False
    assert client.get("/v1/skills", headers=_h("msnses.other")).status_code == 401


def test_dev_tokens_ignored_in_prod_and_service_token_needs_tenant(client: Any) -> None:
    assert client.get("/v1/skills", headers=_h("dev")).status_code == 401
    assert client.get("/v1/skills", headers=_h("svc-secret-token")).status_code == 401
    assert client.get("/v1/skills", headers=_h("svc-secret-token", **{"x-msn-tenant": "t1"})).status_code == 200


def test_cache_key_is_a_hash_not_the_token(platform: FakePlatform) -> None:
    pa = PlatformAuth("http://platform", get=platform)
    pa.resolve("msnses.sess-admin")
    assert all("msnses" not in k for k in pa._cache)
