# ruff: noqa: F811 - pytest fixtures imported from kbfx are re-bound as test parameters
from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest
from kbfx import new_tenant, pg_pool  # noqa: F401 - pytest fixtures (see kbfx.py)

from msn_ai.core.vocabulary import AgentRole
from msn_ai.knowledge.kb.access import InMemoryRoleDomainAccess, PgRoleDomainAccess
from msn_ai.knowledge.kb.domains import DEFAULT_ROLE_ACCESS, SdlcDomain, default_readable, default_writable
from msn_ai.knowledge.kb.items import KnowledgeError

D = SdlcDomain


@pytest.fixture(params=["memory", pytest.param("postgres", marks=pytest.mark.integration)])
def access(request: pytest.FixtureRequest) -> Any:
    if request.param == "memory":
        return InMemoryRoleDomainAccess()
    return PgRoleDomainAccess(request.getfixturevalue("pg_pool"), ttl_s=60)


def test_defaults_mirror_the_seed(access: Any, new_tenant: Callable[[], str]) -> None:
    t = new_tenant()
    for role in DEFAULT_ROLE_ACCESS:
        a = access.access(t, role)
        assert a.source == "default"
        assert a.reads == default_readable(role) and a.writes == default_writable(role), role
    assert access.readable(t, AgentRole.QA) == default_readable("qa")
    assert D.ARCHITECTURE not in access.readable(t, "qa")
    assert access.access(t, "nobody").reads == frozenset()


def test_tenant_override_replaces_the_default_for_that_role_only(access: Any, new_tenant: Callable[[], str]) -> None:
    t, other = new_tenant(), new_tenant()
    a = access.set_role_access(t, "qa", [D.REQUIREMENT, "testing"], [D.TESTING, D.DATA], "user:admin")
    assert a.source == "tenant"
    assert a.reads == {D.REQUIREMENT, D.TESTING, D.DATA} and a.writes == {D.TESTING, D.DATA}
    assert access.readable(t, "qa") == {D.REQUIREMENT, D.TESTING, D.DATA}
    assert access.access(t, "architect").source == "default"
    assert access.access(other, "qa").source == "default"  # other tenants unaffected
    r = access.set_role_access(t, "qa", [], [], "user:admin")  # empty override = reset
    assert r.source == "default" and r.reads == default_readable("qa")
    access.set_role_access(t, "qa", ["product"], [], "user:admin")
    assert access.reset_role_access(t, "qa").source == "default"


def test_invalid_inputs(access: Any, new_tenant: Callable[[], str]) -> None:
    t = new_tenant()
    with pytest.raises(KnowledgeError):
        access.set_role_access(t, "qa", ["nope"], [], "user:admin")
    with pytest.raises(KnowledgeError):
        access.set_role_access("global_msn", "qa", ["product"], [], "user:admin")


def test_pg_cache_ttl() -> None:
    now = [0.0]
    calls: list[str] = []

    class Probe(PgRoleDomainAccess):
        def _load(self, tenant_id: str, role: str) -> Any:
            calls.append(role)
            from msn_ai.knowledge.kb.access import default_access

            return default_access(role)

    p = Probe(None, ttl_s=10, clock=lambda: now[0])
    p.readable("t1", "qa")
    p.readable("t1", "qa")
    assert calls == ["qa"]
    now[0] = 11
    p.readable("t1", "qa")
    assert calls == ["qa", "qa"]
    p.invalidate("t1")
    p.readable("t1", "qa")
    assert len(calls) == 3
