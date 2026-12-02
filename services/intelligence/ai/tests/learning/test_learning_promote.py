"""Project → organization scope promotion (`MemoryManager.promote_scope`) + the leakage detector.

The `fx` fixture is parametrised over the InMemory store and the Postgres/RLS store (`-m integration`)."""
from __future__ import annotations

import pytest
from lfx import auth_lesson, validate_and_approve, write_record
from memfx import Fx

from msn_ai.learning.promote import LeakageError, detect_leaks, detect_leaks_in_text
from msn_ai.memory import LifecycleStatus, MemoryError


def test_leak_detector() -> None:
    types = {f.type for f in detect_leaks_in_text(
        "Fixed in src/api/orders.ts for project p_main (see https://git.acme.io/x, ops@acme.com, host db1.acme.internal, "
        "10.0.3.7, ticket ORD-123)", project_id="p_main")}
    assert types == {"path", "project_id", "url", "email", "host", "ip", "ticket"}
    clean = ("API endpoints that read tenant data need an authorization check; UTF-8 bodies; see CVE-2021-44228; "
             "Lesson LEARN-001 (failure, CODE_LOGIC); CI/CD and/or package.json")
    assert detect_leaks_in_text(clean, project_id="p_main") == []
    found = detect_leaks("plain text", {"lesson": "nothing", "applicable_paths": ["src/api/**"], "evidence_ids":
                                        ["src/x.ts"], "nested": {"root_cause": "broke C:\\repo\\a.py"}})
    assert {(f.type, f.where) for f in found} == {("path", "$content.applicable_paths[0]"),
                                                  ("path", "$content.nested.root_cause")}


def _approved(fx: Fx, **over: object) -> str:
    u = write_record(fx, fx.actor("backend"), auth_lesson(**over))
    return validate_and_approve(fx, u.memory_id).memory_id


def test_promote_requires_human_validated_tenant_target(fx: Fx) -> None:
    cand = write_record(fx, fx.actor("backend"), auth_lesson(learning_id="LEARN-010", applicable_paths=[]))
    with pytest.raises(MemoryError) as e:
        fx.m.promote_scope(fx.human(), cand.memory_id, "tenant", "share")
    assert e.value.reason == "ILLEGAL_TRANSITION"
    mid = _approved(fx, learning_id="LEARN-011", applicable_paths=[])
    for actor, scope, reason in ((fx.actor("backend"), "tenant", "APPROVAL_REQUIRES_HUMAN"),
                                 (fx.human(), "global_msn", "FORBIDDEN"), (fx.human(), "team", "INVALID_INPUT")):
        with pytest.raises(MemoryError) as e:
            fx.m.promote_scope(actor, mid, scope, "share")
        assert e.value.reason == reason
    with pytest.raises(MemoryError) as e:
        fx.m.promote_scope(fx.human(), mid, "tenant", "  ")
    assert e.value.reason == "INVALID_INPUT"


def test_promote_refuses_leaks_then_accepts_redacted_text(fx: Fx) -> None:
    mid = _approved(fx)  # applicable_paths src/api/** → project-specific
    with pytest.raises(LeakageError) as e:
        fx.m.promote_scope(fx.human(), mid, "tenant", "useful for every project")
    assert {f.type for f in e.value.findings} == {"path"} and e.value.reason == "FORBIDDEN"
    with pytest.raises(LeakageError):  # the redacted text must itself be clean
        fx.m.promote_scope(fx.human(), mid, "tenant", "share", redacted_text="see src/api/orders.ts")

    text = ("Lesson LEARN-001 (failure, CODE_LOGIC): backend API endpoints shipped without an authorization check. "
            "Prevention: a negative authorization test exists for each endpoint. Applies to roles: backend.")
    src = fx.m.get(fx.human(), mid)
    org = fx.m.promote_scope(fx.human(), mid, "tenant", "useful for every project", ["review:arch-board"],
                             redacted_text=text)
    assert (org.scope, org.project_id, org.lifecycle_status, org.injection_mode) == (
        "tenant", None, "validated", "inject")
    assert org.memory_id != mid and org.text == text and org.trust_level == "internal"
    assert org.content["scope"] == "tenant" and org.content["applicable_paths"] == []
    assert org.content["promoted_from"] == f"{mid}@v{src.version}" and org.content["applicable_roles"] == ["backend"]
    assert org.provenance.method == f"promote_scope:{mid}@v{src.version}" and "promoted_scope" in org.flags
    ev = {e.evidence_id for e in org.evidence}
    assert {"ev_run_1", f"review:{mid}", "review:arch-board", f"memory:{mid}@v{src.version}"} <= ev
    links = {(x.from_id, x.to_id, x.relation.value) for x in fx.store.list_links(fx.tenant, org.memory_id)}
    assert (org.memory_id, mid, "derived_from") in links
    audit = [a for a in fx.store.list_audit(fx.tenant) if a.action == "promote_scope"]
    assert audit and audit[-1].principal == "human:owner" and audit[-1].detail["source_project"] == fx.project
    # source untouched, call idempotent, approval at org scope is still a separate human step
    assert fx.m.get(fx.human(), mid).version == src.version
    assert fx.m.promote_scope(fx.human(), mid, "tenant", "again", redacted_text=text).memory_id == org.memory_id
    with pytest.raises(MemoryError) as e:
        fx.m.transition(fx.actor("backend"), org.memory_id, LifecycleStatus.APPROVED, reason="agent")
    assert e.value.reason == "APPROVAL_REQUIRES_HUMAN"
    assert fx.m.transition(fx.human(), org.memory_id, LifecycleStatus.APPROVED, reason="org approval").trust_level == \
        "approved"
    # another project of the tenant sees the organization memory, not the project original
    other = fx.actor("backend", project_id="p_other")
    assert fx.m.get(other, org.memory_id).memory_id == org.memory_id
    with pytest.raises(MemoryError):
        fx.m.get(other, mid)


def test_promote_clean_memory_without_redaction(fx: Fx) -> None:
    mid = _approved(fx, learning_id="LEARN-020", applicable_paths=[])
    org = fx.m.promote_scope(fx.human(), mid, "tenant", "generic lesson")
    assert org.scope == "tenant" and org.text == fx.m.get(fx.human(), mid).text
    with pytest.raises(MemoryError) as e:  # already organization scope
        fx.m.promote_scope(fx.human(), org.memory_id, "tenant", "again")
    assert e.value.reason == "INVALID_INPUT"
