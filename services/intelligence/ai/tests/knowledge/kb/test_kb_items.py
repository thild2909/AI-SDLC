# ruff: noqa: F811 - pytest fixtures imported from kbfx are re-bound as test parameters
"""Item-store semantics, run against the in-memory store and (integration) PostgreSQL."""
from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest
from kbfx import new_tenant, pg_pool  # noqa: F401 - pytest fixtures (see kbfx.py)

from msn_ai.knowledge.kb.access import InMemoryRoleDomainAccess
from msn_ai.knowledge.kb.content import content_dict, validate_content
from msn_ai.knowledge.kb.domains import ItemType, KnowledgeBase, SdlcDomain
from msn_ai.knowledge.kb.items import (
    InMemoryItemStore,
    ItemFilter,
    KnowledgeError,
    NewItem,
    NewVersion,
    PgItemStore,
    canonical_hash,
)

HUMAN = "user:alice"


@pytest.fixture(params=["memory", pytest.param("postgres", marks=pytest.mark.integration)])
def store(request: pytest.FixtureRequest) -> Any:
    access = InMemoryRoleDomainAccess()
    if request.param == "memory":
        return InMemoryItemStore(access=access)
    pool = request.getfixturevalue("pg_pool")
    return PgItemStore(pool, access=access)


@pytest.fixture
def tenant(new_tenant: Callable[[], str]) -> str:
    return new_tenant()


def rule(key: str = "BR-1", project: str | None = "p1", statement: str = "Refunds within 30 days",
         **kw: Any) -> NewItem:
    return NewItem(item_type=ItemType.BUSINESS_RULE, item_key=key, title=f"Rule {key}", project_id=project,
                   content={"statement": statement}, **kw)


def test_create_defaults_kb_and_domain(store: Any, tenant: str) -> None:
    it = store.create(tenant, rule(), HUMAN)
    assert it.kb is KnowledgeBase.PROJECT and it.sdlc_domain is SdlcDomain.BUSINESS
    assert it.status == "draft" and it.current_version == 1 and it.approved_version is None
    org = store.create(tenant, NewItem(item_type=ItemType.CODING_STANDARD, item_key="TS", title="TS standard",
                                       content={"summary": "strict mode"}), HUMAN)
    assert org.kb is KnowledgeBase.ORGANIZATION and org.project_id is None
    assert org.sdlc_domain is SdlcDomain.TECHNICAL
    v = store.get_version(tenant, it.item_id)
    assert v.version == 1 and "Refunds within 30 days" in v.body
    canon = content_dict(validate_content(ItemType.BUSINESS_RULE, {"statement": "Refunds within 30 days"}))
    assert v.content_hash == canonical_hash(canon) and v.content["statement"] == "Refunds within 30 days"
    doc = store.create(tenant, NewItem(item_type=ItemType.DOCUMENT, item_key="D", title="Doc", project_id="p1",
                                       sdlc_domain=SdlcDomain.SECURITY, content={"text": "x"}), HUMAN)
    assert doc.sdlc_domain is SdlcDomain.SECURITY


def test_scope_rule_and_validation(store: Any, tenant: str) -> None:
    with pytest.raises(KnowledgeError) as e1:
        store.create(tenant, rule(kb=KnowledgeBase.ORGANIZATION), HUMAN)
    assert e1.value.code == "INVALID"
    with pytest.raises(KnowledgeError) as e2:
        store.create(tenant, rule(project=None, kb=KnowledgeBase.PROJECT), HUMAN)
    assert e2.value.code == "INVALID"
    with pytest.raises(KnowledgeError) as e3:
        store.create(tenant, NewItem(item_type=ItemType.PRD, item_key="PRD", title="PRD", project_id="p1",
                                     content={"goals": ["x"]}), HUMAN)
    assert e3.value.code == "INVALID" and "summary" in str(e3.value)
    store.create(tenant, rule(), HUMAN)
    with pytest.raises(KnowledgeError) as e4:
        store.create(tenant, rule(), HUMAN)
    assert e4.value.code == "CONFLICT"
    store.create(tenant, rule(project="p2"), HUMAN)  # same key in another project is fine


def test_versions_are_immutable_and_hash_deduplicated(store: Any, tenant: str) -> None:
    it = store.create(tenant, rule(), HUMAN)
    same, v1 = store.add_version(tenant, it.item_id, NewVersion(content={"statement": "Refunds within 30 days"}),
                                 HUMAN)
    assert same.current_version == 1 and v1.version == 1  # identical content → no-op
    upd, v2 = store.add_version(tenant, it.item_id, NewVersion(content={"statement": "Refunds within 14 days"},
                                                                change_note="shorter", status="proposed"), HUMAN)
    assert upd.current_version == 2 and upd.status == "proposed" and v2.change_note == "shorter"
    hist = store.history(tenant, it.item_id)
    assert [v.version for v in hist] == [1, 2]
    assert "30 days" in hist[0].body and "14 days" in hist[1].body
    with pytest.raises(KnowledgeError) as e:
        store.add_version(tenant, it.item_id, NewVersion(content={"statement": "x"}, expected_version=1), HUMAN)
    assert e.value.code == "CONFLICT"


def test_approval_requires_a_human(store: Any, tenant: str) -> None:
    it = store.create(tenant, rule(), HUMAN)
    for principal, run in (("agent:architect", None), ("user:bob", "run_123")):
        with pytest.raises(KnowledgeError) as e:
            store.approve(tenant, it.item_id, principal, agent_run_id=run)
        assert e.value.code == "FORBIDDEN"
    with pytest.raises(KnowledgeError) as e2:
        store.approve(tenant, it.item_id, HUMAN, version=7)
    assert e2.value.code == "CONFLICT"
    ok = store.approve(tenant, it.item_id, "user:lead", version=1)
    assert ok.status == "approved" and ok.approved_version == 1 and ok.approved_by == "user:lead"
    # a later draft keeps the approved version pinned
    upd, _ = store.add_version(tenant, it.item_id, NewVersion(content={"statement": "new"}), HUMAN)
    assert upd.status == "draft" and upd.current_version == 2 and upd.approved_version == 1


def test_retire_and_supersede_are_terminal(store: Any, tenant: str) -> None:
    a = store.create(tenant, rule("A"), HUMAN)
    b = store.create(tenant, rule("B"), HUMAN)
    s = store.supersede(tenant, a.item_id, HUMAN, superseded_by=b.item_id)
    assert s.status == "superseded"
    assert [r.relation for r in store.relations(tenant, a.ref, direction="in")] == ["supersedes"]
    for op in (lambda: store.approve(tenant, a.item_id, HUMAN),
               lambda: store.add_version(tenant, a.item_id, NewVersion(content={"statement": "z"}), HUMAN),
               lambda: store.retire(tenant, a.item_id, HUMAN)):
        with pytest.raises(KnowledgeError) as e:
            op()
        assert e.value.code == "ILLEGAL_TRANSITION"
    assert store.retire(tenant, b.item_id, HUMAN).status == "retired"
    with pytest.raises(KnowledgeError) as e2:
        store.retire(tenant, "ki_missing", HUMAN)
    assert e2.value.code == "NOT_FOUND"


def test_role_write_guard(store: Any, tenant: str) -> None:
    adr_like = NewItem(item_type=ItemType.SYSTEM_DESIGN, item_key="SD", title="Design", project_id="p1",
                       content={"summary": "modular monolith"})
    with pytest.raises(KnowledgeError) as e:
        store.create(tenant, adr_like, "agent:qa", role="qa")
    assert e.value.code == "FORBIDDEN"
    it = store.create(tenant, adr_like, "agent:architect", role="architect")
    with pytest.raises(KnowledgeError):
        store.add_version(tenant, it.item_id, NewVersion(content={"summary": "x"}), "agent:dev", role="developer")


def test_list_filters(store: Any, tenant: str) -> None:
    a = store.create(tenant, rule("A"), HUMAN)
    store.create(tenant, rule("B", project="p2"), HUMAN)
    org = store.create(tenant, NewItem(item_type=ItemType.SECURITY_POLICY, item_key="SEC", title="Sec",
                                       content={"summary": "mfa"}), HUMAN)
    store.approve(tenant, a.item_id, HUMAN)
    ids = {i.item_id for i in store.list_items(tenant, ItemFilter(project_id="p1"))}
    assert a.item_id in ids and org.item_id in ids and len(ids) == 2
    only_p1 = store.list_items(tenant, ItemFilter(project_id="p1", include_organization=False))
    assert [i.item_id for i in only_p1] == [a.item_id]
    assert [i.item_id for i in store.list_items(tenant, ItemFilter(kb=KnowledgeBase.ORGANIZATION))] == [org.item_id]
    assert [i.item_id for i in store.list_items(tenant, ItemFilter(statuses=["approved"]))] == [a.item_id]
    sec = store.list_items(tenant, ItemFilter(sdlc_domains=[SdlcDomain.SECURITY], item_type=ItemType.SECURITY_POLICY))
    assert [i.item_id for i in sec] == [org.item_id]
    assert len(store.list_items(tenant)) == 3


def test_relations_and_traverse(store: Any, tenant: str) -> None:
    rels = [("wi:W1", "spec:S1", "decomposed_into"), ("spec:S1", "req:R1", "decomposed_into"),
            ("req:R1", "ki:TC1", "verified_by"), ("ki:TC1", "ki:TR1", "execution_result"),
            ("adr:A1", "req:R1", "constrains")]
    for f, t, r in rels:
        store.add_relation(tenant, f, t, r, HUMAN)
    store.add_relation(tenant, "wi:W1", "spec:S1", "decomposed_into", HUMAN)  # idempotent
    assert len(store.relations(tenant)) == 5
    out2 = store.traverse(tenant, "wi:W1", depth=2)
    assert [(h.ref, h.depth) for h in out2] == [("spec:S1", 1), ("req:R1", 2)]
    out4 = store.traverse(tenant, "wi:W1", depth=4)
    assert [(h.ref, h.depth) for h in out4][-1] == ("ki:TR1", 4)
    only = store.traverse(tenant, "req:R1", relations=["verified_by"], depth=5)
    assert [h.ref for h in only] == ["ki:TC1"]
    back = store.traverse(tenant, "req:R1", direction="in", depth=3)
    assert {h.ref for h in back} == {"spec:S1", "adr:A1", "wi:W1"}
    both = store.traverse(tenant, "ki:TC1", direction="both", depth=1)
    assert {h.ref for h in both} == {"req:R1", "ki:TR1"}
    assert store.remove_relation(tenant, "adr:A1", "req:R1", "constrains") is True
    assert store.remove_relation(tenant, "adr:A1", "req:R1", "constrains") is False
    for bad in (("x", "ki:1", "references"), ("ki:1", "ki:1", "references"), ("ki:1", "ki:2", "likes")):
        with pytest.raises(KnowledgeError):
            store.add_relation(tenant, *bad, by=HUMAN)
    with pytest.raises(KnowledgeError):
        store.traverse(tenant, "wi:W1", relations=["likes"])
