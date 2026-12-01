"""Shared KG contract tests: every test runs against InMemoryKgStore and (marker `integration`) PgKgStore (Postgres)."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import pytest

from msn_ai.knowledge.graph import EdgeObservation, GraphProvider, KnowledgeGraph, NodeObservation
from msn_ai.knowledge.model import EdgeFilter, KgAnchor, KgEdge, KgError, KgNode
from msn_ai.knowledge.vocabulary import EdgeRel, EdgeSource, NodeKind

K = NodeKind
R = EdgeRel


def o(kg: KnowledgeGraph, t: str, kind: NodeKind, state: str | None = None, **identity: object) -> KgNode:
    return kg.observe(t, NodeObservation(kind=kind, identity=identity, state=state)).node


@dataclass
class Seed:
    repo: KgNode
    comp: KgNode
    auth: KgNode
    billing: KgNode
    svc: KgNode
    login: KgNode
    charge: KgNode
    jwt9: KgNode
    jwt8: KgNode
    ds: KgNode
    users: KgNode


def seed(kg: KnowledgeGraph, t: str) -> Seed:
    """repo ⊃ component(api) ⊃ module(src/auth), module(src/billing); endpoints; deps; datastore."""
    s = Seed(
        repo=o(kg, t, K.REPOSITORY, repo="acme/app"),
        comp=o(kg, t, K.COMPONENT, repo="acme/app", name="api"),
        auth=o(kg, t, K.MODULE, repo="acme/app", path="src/auth"),
        billing=o(kg, t, K.MODULE, repo="acme/app", path="src/billing"),
        svc=o(kg, t, K.SERVICE, name="api"),
        login=o(kg, t, K.API_ENDPOINT, service="api", method="POST", path="/login"),
        charge=o(kg, t, K.API_ENDPOINT, service="api", method="POST", path="/charges"),
        jwt9=o(kg, t, K.DEPENDENCY, ecosystem="npm", name="jsonwebtoken", version="9.0.2"),
        jwt8=o(kg, t, K.DEPENDENCY, ecosystem="npm", name="jsonwebtoken", version="8.5.1"),
        ds=o(kg, t, K.DATASTORE, engine="postgres", name="main"),
        users=o(kg, t, K.TABLE, datastore="ds:postgres:main", name="users"),
    )

    def r(a: KgNode, rel: EdgeRel, b: KgNode, src: EdgeSource = EdgeSource.CODE_INDEX) -> None:
        kg.relate(t, EdgeObservation(a.node_id, b.node_id, rel, src))

    r(s.repo, R.CONTAINS, s.comp)
    r(s.comp, R.CONTAINS, s.auth)
    r(s.comp, R.CONTAINS, s.billing)
    r(s.svc, R.CONTAINS, s.comp)
    r(s.comp, R.EXPOSES, s.login)
    r(s.comp, R.EXPOSES, s.charge)
    r(s.login, R.DEPENDS_ON, s.auth)
    r(s.charge, R.DEPENDS_ON, s.billing)
    r(s.billing, R.DEPENDS_ON, s.auth)
    r(s.auth, R.DEPENDS_ON, s.jwt9, EdgeSource.MANIFEST)
    r(s.comp, R.DEPENDS_ON, s.jwt9, EdgeSource.MANIFEST)
    r(s.ds, R.CONTAINS, s.users)
    r(s.auth, R.READS, s.users)
    r(s.billing, R.WRITES, s.ds)
    return s


Env = Callable[[], Any]


def test_upsert_by_identity_never_duplicates_and_merges_props(make_env: Env) -> None:
    e = make_env()
    a = e.kg.observe(e.tenant, NodeObservation(K.API_ENDPOINT, {"service": "api", "method": "get", "path": "/users/:id"},
                                               props={"handler": "show"}))
    e.clock.advance()
    b = e.kg.observe(e.tenant, NodeObservation(K.API_ENDPOINT, {"service": "API", "method": "GET",
                                                                "path": "/users/{userId}/"}, props={"auth": True}))
    assert a.created and not b.created and b.changed
    assert b.node.node_id == a.node.node_id
    assert b.node.props["handler"] == "show" and b.node.props["auth"] is True
    assert len(e.kg.find(e.tenant, kinds=[K.API_ENDPOINT])) == 1
    c = e.kg.observe(e.tenant, NodeObservation(K.API_ENDPOINT, {"service": "api", "method": "GET", "path": "/users/:id"},
                                               props={"auth": True}))
    assert not c.changed
    assert e.kg.resolve(e.tenant, K.API_ENDPOINT, {"service": "api", "method": "GET", "path": "/users/7"}) is None
    assert e.kg.get_node(e.tenant, a.node.node_id) == b.node


def test_closed_vocabulary_no_self_loops_graph_separation_domain_range(make_env: Env) -> None:
    e = make_env()
    s = seed(e.kg, e.tenant)
    with pytest.raises(KgError, match="self loop"):
        e.kg.relate(e.tenant, EdgeObservation(s.auth.node_id, s.auth.node_id, R.DEPENDS_ON, EdgeSource.CODE_INDEX))
    with pytest.raises(KgError, match="unknown relation"):
        e.kg.relate(e.tenant, EdgeObservation(s.auth.node_id, s.billing.node_id, "CALLS", EdgeSource.CODE_INDEX))
    with pytest.raises(KgError, match="unknown edge source"):
        e.kg.relate(e.tenant, EdgeObservation(s.auth.node_id, s.billing.node_id, R.DEPENDS_ON, "guess"))
    with pytest.raises(KgError, match="cannot end at dependency"):
        e.kg.relate(e.tenant, EdgeObservation(s.auth.node_id, s.jwt9.node_id, R.EXPOSES, EdgeSource.CODE_INDEX))
    run = o(e.kg, e.tenant, K.AGENT_RUN, ref="ar_1")
    with pytest.raises(KgError, match="anchors"):
        e.kg.relate(e.tenant, EdgeObservation(run.node_id, s.auth.node_id, R.DEPENDS_ON, EdgeSource.DERIVED))
    with pytest.raises(KgError, match="unknown node kind"):
        e.kg.observe(e.tenant, NodeObservation("widget", {}))
    with pytest.raises(KgError, match="missing identity"):
        e.kg.observe(e.tenant, NodeObservation(K.MODULE, {"repo": "x"}))


def test_agents_may_not_assert_containment(make_env: Env) -> None:
    e = make_env()
    s = seed(e.kg, e.tenant)
    with pytest.raises(KgError) as err:
        e.kg.relate(e.tenant, EdgeObservation(s.comp.node_id, s.users.node_id, R.CONTAINS, EdgeSource.AGENT_OBSERVATION))
    assert err.value.code == "POLICY_DENY"


def test_keeps_the_stronger_provenance(make_env: Env) -> None:
    e = make_env()
    s = seed(e.kg, e.tenant)
    e.clock.advance()
    ed = e.kg.relate(e.tenant, EdgeObservation(s.login.node_id, s.auth.node_id, R.DEPENDS_ON,
                                               EdgeSource.AGENT_OBSERVATION))
    assert ed.source is EdgeSource.CODE_INDEX and ed.observed_at == e.clock.iso()
    e2 = e.kg.relate(e.tenant, EdgeObservation(s.login.node_id, s.billing.node_id, R.DEPENDS_ON,
                                               EdgeSource.AGENT_OBSERVATION))
    assert e2.source is EdgeSource.AGENT_OBSERVATION
    e3 = e.kg.relate(e.tenant, EdgeObservation(s.login.node_id, s.billing.node_id, R.DEPENDS_ON, EdgeSource.HUMAN))
    assert e3.source is EdgeSource.HUMAN


def test_impact_reverse_traversal_depth_and_kinds(make_env: Env) -> None:
    e = make_env()
    s = seed(e.kg, e.tenant)
    hits = e.kg.impact(e.tenant, s.auth.node_id, kinds=[K.SERVICE, K.API_ENDPOINT])
    assert [(h.node.identity_key, h.depth) for h in hits] == [
        ("svc:api|POST|/login", 1), ("svc:api", 2), ("svc:api|POST|/charges", 2)]
    shallow = e.kg.impact(e.tenant, s.auth.node_id, depth=1)
    assert sorted(h.node.identity_key for h in shallow) == sorted(
        ["acme/app#api", "acme/app:src/billing", "svc:api|POST|/login"])
    via_dep = e.kg.impact(e.tenant, s.jwt9.node_id, rels=[R.DEPENDS_ON], depth=3)
    assert sorted(h.node.kind.value for h in via_dep) == ["api_endpoint", "api_endpoint", "component", "module", "module"]
    with pytest.raises(KgError, match="not found"):
        e.kg.impact(e.tenant, "node_missing")


def test_dependents_of_datastore_include_table_readers(make_env: Env) -> None:
    e = make_env()
    s = seed(e.kg, e.tenant)
    deps = e.kg.dependents_of(e.tenant, s.ds.node_id)
    assert [(d.node.identity_key, [r.value for r in d.rels], d.via.kind.value) for d in deps] == [
        ("acme/app:src/auth", ["READS"], "table"), ("acme/app:src/billing", ["WRITES"], "datastore")]
    assert [d.node.identity_key for d in e.kg.dependents_of(e.tenant, s.users.node_id)] == ["acme/app:src/auth"]


def test_upgrade_impact(make_env: Env) -> None:
    e = make_env()
    seed(e.kg, e.tenant)
    up = e.kg.upgrade_impact(e.tenant, "npm", "jsonwebtoken")
    assert [(v.dependency.identity_key, [u.identity_key for u in v.users]) for v in up.versions] == [
        ("npm:jsonwebtoken@8.5.1", []), ("npm:jsonwebtoken@9.0.2", ["acme/app#api", "acme/app:src/auth"])]
    keys = [h.node.identity_key for h in up.impacted]
    assert "svc:api" in keys and "svc:api|POST|/login" in keys
    v8 = e.kg.upgrade_impact(e.tenant, "npm", "jsonwebtoken", version="8.5.1")
    assert len(v8.versions) == 1 and v8.impacted == []


def test_validity_windows_and_as_of_queries(make_env: Env) -> None:
    e = make_env()
    s = seed(e.kg, e.tenant)
    t0 = e.clock.iso()
    e.clock.advance(60)
    e.kg.unrelate(e.tenant, s.auth.node_id, s.jwt9.node_id, R.DEPENDS_ON)
    e.kg.relate(e.tenant, EdgeObservation(s.auth.node_id, s.jwt8.node_id, R.DEPENDS_ON, EdgeSource.MANIFEST))
    e.kg.expire(e.tenant, s.charge.node_id)
    t1 = e.clock.iso()
    e.clock.advance(60)
    now = e.kg.upgrade_impact(e.tenant, "npm", "jsonwebtoken")
    assert [(v.dependency.identity_key, [u.identity_key for u in v.users]) for v in now.versions] == [
        ("npm:jsonwebtoken@8.5.1", ["acme/app:src/auth"]), ("npm:jsonwebtoken@9.0.2", ["acme/app#api"])]
    then = e.kg.upgrade_impact(e.tenant, "npm", "jsonwebtoken", as_of=t0)
    v9 = next(v for v in then.versions if v.dependency.identity_key.endswith("9.0.2"))
    assert [u.identity_key for u in v9.users] == ["acme/app#api", "acme/app:src/auth"]
    assert [n.identity_key for n in e.kg.find(e.tenant, kinds=[K.API_ENDPOINT])] == ["svc:api|POST|/login"]
    assert len(e.kg.find(e.tenant, kinds=[K.API_ENDPOINT], as_of=t0)) == 2
    assert len(e.kg.find(e.tenant, kinds=[K.API_ENDPOINT], include_expired=True)) == 2
    assert e.kg.impact(e.tenant, s.billing.node_id, kinds=[K.API_ENDPOINT]) == []
    then_imp = e.kg.impact(e.tenant, s.billing.node_id, kinds=[K.API_ENDPOINT], as_of=t0)
    assert [h.node.identity_key for h in then_imp] == ["svc:api|POST|/charges"]
    rev = e.kg.observe(e.tenant, NodeObservation(K.API_ENDPOINT, {"service": "api", "method": "POST", "path": "/charges"}))
    assert rev.node.valid_until is None and rev.node.valid_from > t1


def test_adrs_affecting_and_state_machine(make_env: Env) -> None:
    e = make_env()
    s = seed(e.kg, e.tenant)
    adr7 = e.kg.observe(e.tenant, NodeObservation(K.ADR, {"id": "ADR-7"}, props={"title": "OAuth2"}, state="proposed")).node
    e.kg.transition(e.tenant, adr7.node_id, "accepted")
    adr3 = o(e.kg, e.tenant, K.ADR, id="ADR-3")
    e.kg.transition(e.tenant, adr3.node_id, "accepted")
    adr1 = o(e.kg, e.tenant, K.ADR, id="ADR-1")
    e.kg.transition(e.tenant, adr1.node_id, "accepted")
    e.kg.transition(e.tenant, adr1.node_id, "superseded")
    e.kg.relate(e.tenant, EdgeObservation(adr7.node_id, s.auth.node_id, R.AFFECTS, EdgeSource.ADR))
    e.kg.relate(e.tenant, EdgeObservation(s.comp.node_id, adr3.node_id, R.DECIDED_BY, EdgeSource.ADR))
    e.kg.relate(e.tenant, EdgeObservation(adr1.node_id, s.auth.node_id, R.AFFECTS, EdgeSource.ADR))
    assert [a.identity_key for a in e.kg.adrs_affecting(e.tenant, s.auth.node_id)] == ["adr:3", "adr:7"]
    assert [a.identity_key for a in e.kg.adrs_affecting(e.tenant, s.auth.node_id, include_containers=False)] == ["adr:7"]
    assert [a.identity_key for a in e.kg.adrs_affecting(e.tenant, s.auth.node_id, active_only=False)] == [
        "adr:1", "adr:3", "adr:7"]
    with pytest.raises(KgError, match="illegal adr transition"):
        e.kg.transition(e.tenant, adr1.node_id, "accepted")
    with pytest.raises(KgError, match="stateless"):
        e.kg.observe(e.tenant, NodeObservation(K.MODULE, {"repo": "x", "path": "y"}, state="open"))


def test_traceability_api_to_incident(make_env: Env) -> None:
    e = make_env()
    t = e.tenant
    s = seed(e.kg, t)
    task = o(e.kg, t, K.TASK, ref="t_1")
    run = o(e.kg, t, K.AGENT_RUN, ref="ar_1")
    cc = o(e.kg, t, K.CODE_CHANGE, repo="acme/app", sha="c101")
    tr = o(e.kg, t, K.TEST_RUN, state="running", ref="tr_1")
    rel = o(e.kg, t, K.RELEASE, name="app", version="1.4.0")
    inc = o(e.kg, t, K.INCIDENT, ref="inc_9")
    unrelated = o(e.kg, t, K.CODE_CHANGE, repo="acme/app", sha="zzz")
    adr = o(e.kg, t, K.ADR, id="7")
    rl = e.kg.relate
    rl(t, EdgeObservation(adr.node_id, s.auth.node_id, R.AFFECTS, EdgeSource.ADR))
    rl(t, EdgeObservation(task.node_id, run.node_id, R.SPAWNS, EdgeSource.DERIVED))
    rl(t, EdgeObservation(run.node_id, cc.node_id, R.YIELDS, EdgeSource.DERIVED))
    rl(t, EdgeObservation(tr.node_id, cc.node_id, R.COVERS, EdgeSource.DERIVED))
    rl(t, EdgeObservation(cc.node_id, rel.node_id, R.SHIPPED_IN, EdgeSource.DERIVED))
    rl(t, EdgeObservation(rel.node_id, inc.node_id, R.CAUSED, EdgeSource.HUMAN))
    e.kg.anchor(t, cc.node_id, s.auth.node_id, "modifies")
    e.kg.anchor(t, tr.node_id, s.login.node_id, "tests")
    e.kg.anchor(t, unrelated.node_id, s.billing.node_id, "modifies")
    with pytest.raises(KgError, match="anchors link"):
        e.kg.anchor(t, s.auth.node_id, cc.node_id, "touches")
    rep = e.kg.traceability(t, s.login.node_id)
    assert [n.identity_key for n in rep.code_changes] == ["acme/app@c101"]
    assert [n.identity_key for n in rep.agent_runs] == ["agent_run:ar_1"]
    assert [n.identity_key for n in rep.tasks] == ["task:t_1"]
    assert [n.identity_key for n in rep.test_runs] == ["test_run:tr_1"]
    assert [n.identity_key for n in rep.releases] == ["app@1.4.0"]
    assert [n.identity_key for n in rep.incidents] == ["incident:inc_9"]
    assert [n.identity_key for n in rep.adrs] == ["adr:7"]
    assert len(rep.links) >= 5 and len(rep.anchors) == 2
    assert rep.to_dict()["root"]["identity_key"] == "svc:api|POST|/login"


def test_glossary(make_env: Env) -> None:
    e = make_env()
    s = seed(e.kg, e.tenant)
    e.kg.define_term(e.tenant, "Work Item", "A unit of requested change", aliases=["WI", "ticket"],
                     defined_by=s.repo.node_id)
    e.kg.define_term(e.tenant, "work  item", "A unit of requested change (v2)")
    g = e.kg.glossary(e.tenant)
    assert len(g) == 1 and g[0].definition == "A unit of requested change (v2)"
    hit = e.kg.lookup_term(e.tenant, "wi")
    assert hit is not None and hit.term == "work  item"
    assert len(e.kg.terms_in(e.tenant, "Close the ticket after review")) == 1
    assert e.kg.terms_in(e.tenant, "tickets galore") == []
    assert len(e.kg.edges(e.tenant, to_ids=[g[0].node.node_id], rels=[R.DEFINES_TERM])) == 1


def test_graph_provider_renders_facts(make_env: Env) -> None:
    e = make_env()
    s = seed(e.kg, e.tenant)
    gp = GraphProvider(e.kg, e.tenant)
    facts = gp.neighbors(s.auth.node_id, [R.DEPENDS_ON, R.READS], 1)
    assert [f.text for f in facts] == [
        "api_endpoint svc:api|POST|/login DEPENDS_ON module acme/app:src/auth [code_index]",
        "module acme/app:src/auth DEPENDS_ON dependency npm:jsonwebtoken@9.0.2 [manifest]",
        "module acme/app:src/auth READS table ds:postgres:main|public.users [code_index]",
        "module acme/app:src/billing DEPENDS_ON module acme/app:src/auth [code_index]",
    ]
    deeper = gp.neighbors(s.auth.node_id, [R.DEPENDS_ON], 2)
    assert any(f.depth == 2 and "/charges" in f.text for f in deeper)
    assert gp.neighbors("node_missing") == []


def test_tenant_isolation(make_env: Env) -> None:
    """Same identity in two tenants ⇒ two nodes; no read, link, anchor or traversal crosses the tenant boundary."""
    a_env = make_env()
    b_env = make_env()
    kg_a, kg_b = a_env.kg, KnowledgeGraph(a_env.store, clock=a_env.clock, new_id=b_env.kg._new_id)
    a = o(kg_a, a_env.tenant, K.MODULE, repo="acme/app", path="src")
    b = o(kg_b, b_env.tenant, K.MODULE, repo="acme/app", path="src")
    ev_b = o(kg_b, b_env.tenant, K.CODE_CHANGE, repo="acme/app", sha="abc")
    assert a.node_id != b.node_id
    assert kg_b.get_node(b_env.tenant, a.node_id) is None
    assert [n.node_id for n in kg_b.find(b_env.tenant, kinds=[K.MODULE])] == [b.node_id]
    with pytest.raises(KgError, match="not found"):
        kg_b.relate(b_env.tenant, EdgeObservation(b.node_id, a.node_id, R.DEPENDS_ON, EdgeSource.CODE_INDEX))
    with pytest.raises(KgError, match="not found"):
        kg_b.anchor(b_env.tenant, ev_b.node_id, a.node_id, "modifies")
    # bypassing the service: the store itself refuses cross-tenant edges / anchors
    ts = a_env.clock.iso()
    with pytest.raises(ValueError):
        a_env.store.put_edge(KgEdge(tenant_id=b_env.tenant, from_id=b.node_id, to_id=a.node_id, rel=R.DEPENDS_ON,
                                    source=EdgeSource.CODE_INDEX, observed_at=ts, valid_from=ts))
    with pytest.raises(ValueError):
        a_env.store.put_anchor(KgAnchor(tenant_id=b_env.tenant, evidence_node_id=ev_b.node_id,
                                        knowledge_node_id=a.node_id, relation="modifies", created_at=ts))
    assert a_env.store.traverse(b_env.tenant, [a.node_id], None, "both", 3, ts) == []
    assert a_env.store.list_edges(b_env.tenant, EdgeFilter()) == []
    with pytest.raises(KgError, match="tenant_id is required"):
        kg_a.find("", kinds=[K.MODULE])
