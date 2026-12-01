"""Retrieval Engine (docs/07 §7): hard access filter, strategies, temporal, ranking, budget, abstention, conflicts."""
from __future__ import annotations

import time
from typing import Any

import pytest
from memfx import FakeGraph, FakeVerifier, Fx, make_fx, retrieve_as, seed_approved, seed_as_human, w
from msn_ai.memory import MemoryError, MemoryEvaluator, MemoryStore
from msn_ai.memory.store import ScoredId, UnitFilter


class LeakyStore:
    """A deliberately broken store that leaks rows from another tenant (proves the in-code hard filter)."""

    def __init__(self, inner: MemoryStore, leak_tenant: str) -> None:
        self.inner = inner
        self.leak = leak_tenant

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)

    def query(self, tenant_id: str, f: UnitFilter) -> list[Any]:
        return [*self.inner.query(tenant_id, f),
                *self.inner.query(self.leak, f.with_(project=None, ids=None, subjects=None))]

    def search_text(self, tenant_id: str, f: UnitFilter, tokens: list[str], limit: int) -> list[ScoredId]:
        return [*self.inner.search_text(tenant_id, f, tokens, limit),
                *self.inner.search_text(self.leak, f.with_(project=None), tokens, limit)]


def ids_of(r: Any) -> list[str]:
    return [i.memory_id for i in [*r.items, *r.shadow]]


def test_hard_access_filter(make_store: Any) -> None:
    f = make_fx(make_store())
    ok = seed_approved(f, domain="failure", subject="payments.retry",
                       content="payment webhook retry storms need idempotency keys")
    conf = seed_approved(f, domain="failure", subject="payments.fraud",
                         content="payment webhook fraud rules (confidential)", classification="confidential")
    restricted = seed_approved(f, domain="security", subject="payments.keys",
                               content="payment webhook signing key rotation runbook", classification="restricted")
    qa_only = seed_approved(f, domain="failure", subject="payments.qa", content="payment webhook test fixtures",
                            access_roles=["qa"])
    other_project = w(f, f.actor("developer", project_id="p_other"), "op", domain="failure", subject="payments.other",
                      content="payment webhook other project")
    other = make_fx(f.store, f"{f.tenant}_b")
    seed_approved(other, domain="failure", subject="payments.tenantb", content="payment webhook tenant b")

    seen = ids_of(retrieve_as(f, "developer", "developer.bugfix", query="payment webhook"))
    assert ok.memory_id in seen and conf.memory_id in seen  # developer clearance = confidential
    assert restricted.memory_id not in seen and qa_only.memory_id not in seen and other_project.memory_id not in seen
    assert all(i.startswith(f"mem_{f.tenant}_") for i in seen)

    sec = retrieve_as(f, "security", "security.default", query="payment webhook signing key")
    assert restricted.memory_id not in [i.memory_id for i in sec.items]
    sec_zdr = retrieve_as(f, "security", "security.default", query="payment webhook signing key", zdr=True)
    assert restricted.memory_id in [i.memory_id for i in sec_zdr.items]
    assert any(a.action == "read.restricted" and restricted.memory_id in a.memory_ids
               for a in f.store.list_audit(f.tenant))

    low = make_fx(f.store, f.tenant, role_clearance={"developer": "internal"})
    low.clock.set(f.clock.now())
    assert conf.memory_id not in ids_of(retrieve_as(low, "developer", "developer.bugfix", query="payment webhook"))
    with pytest.raises(MemoryError) as e:
        retrieve_as(f, "qa", "developer.bugfix", query="x")
    assert e.value.reason == "FORBIDDEN"


def test_isolation_violations_counted_and_dropped(make_store: Any) -> None:
    base = make_store()
    victim = make_fx(base, f"pyt_leak_{time.time_ns()}_v")
    seed_approved(victim, domain="failure", subject="victim.secret", content="victim failure memory about webhooks")
    f = make_fx(LeakyStore(base, victim.tenant), f"pyt_leak_{time.time_ns()}_a")  # type: ignore[arg-type]
    seed_approved(f, domain="failure", subject="own", content="own failure memory about webhooks")
    r = retrieve_as(f, "developer", "developer.bugfix", query="failure memory webhooks")
    assert all(i.startswith(f"mem_{f.tenant}_") for i in ids_of(r))
    rec = base.get_retrieval(f.tenant, r.retrieval_id)
    assert rec is not None and rec.stats.isolation_violations > 0
    assert MemoryEvaluator(base).report(f.tenant).isolation_violations > 0


def test_candidates_only_shadow_and_shadow_arm(fx: Fx) -> None:
    appr = seed_approved(fx, domain="failure", subject="redis.timeout", content="redis timeout under load: raise pool size")
    cand = w(fx, fx.actor("developer"), "c", domain="failure", subject="redis.timeout.alt",
             content="redis timeout under load: disable keepalive")
    r = retrieve_as(fx, "developer", "developer.bugfix", query="redis timeout under load")
    assert [i.memory_id for i in r.items] == [appr.memory_id]
    assert [i.memory_id for i in r.shadow] == [cand.memory_id]
    usage = fx.store.list_usage(fx.tenant, retrieval_id=r.retrieval_id)
    assert sorted((u.memory_id, u.mode) for u in usage) == sorted([(appr.memory_id, "inject"), (cand.memory_id, "shadow")])
    ctl = retrieve_as(fx, "developer", "developer.bugfix", query="redis timeout under load", shadow_only=True)
    assert ctl.items == [] and appr.memory_id in [i.memory_id for i in ctl.shadow]
    rec = fx.store.get_retrieval(fx.tenant, ctl.retrieval_id)
    assert rec is not None and rec.mode == "shadow"


def test_strategies_exact_bm25_vector_procedural_graph_links(make_store: Any) -> None:
    graph = FakeGraph({"auth-service": ["token-service"], "token-service": ["key-store"]})
    f = make_fx(make_store(), graph=graph)
    exact = seed_as_human(f, domain="repository", subject="runtime.node.version", content={"value": "22"})
    lexical = seed_approved(f, domain="failure", subject="jwt.skew", content="JWT clock skew breaks token validation")
    proc = seed_approved(f, domain="learning", form="procedural", subject="playbook.auth-endpoint",
                         content="Playbook: add authenticated endpoint — middleware, scopes, tests")
    neighbour = seed_as_human(f, domain="repository", subject="token-service", content="token service issues signed tokens")
    linked = seed_approved(f, domain="failure", subject="ntp.drift", content="NTP drift on build agents")
    f.m.link(f.human(), lexical.memory_id, linked.memory_id, "similar")

    ex = retrieve_as(f, "developer", "developer.bugfix", subjects=["runtime.node.version"])
    assert [i.memory_id for i in ex.items] == [exact.memory_id]
    assert "exact" in ex.items[0].strategies and ex.items[0].components.relevance == 1

    q = retrieve_as(f, "developer", "developer.bugfix", query="jwt token validation authenticated endpoint",
                    components=["auth-service"])
    by_id = {i.memory_id: i for i in [*q.items, *q.shadow]}
    assert {"bm25", "vector"} <= set(by_id[lexical.memory_id].strategies)
    assert "procedural" in by_id[proc.memory_id].strategies
    assert "graph" in by_id[neighbour.memory_id].strategies
    assert "graph" in by_id[linked.memory_id].strategies


def test_temporal_as_of(fx: Fx) -> None:
    v20 = seed_as_human(fx, domain="repository", subject="runtime.node.version", content={"value": "20"},
                        text="Project runs Node.js 20")
    t_between = fx.m.now()
    fx.clock.advance(days=10)
    v22 = seed_as_human(fx, domain="repository", subject="runtime.node.version", content={"value": "22"},
                        text="Project upgraded to Node.js 22")
    fx.m.supersede(fx.human(), v20.memory_id, v22.memory_id, "upgrade")
    now = retrieve_as(fx, "developer", "developer.bugfix", query="node.js version")
    assert [i.memory_id for i in now.items] == [v22.memory_id]
    past = retrieve_as(fx, "developer", "developer.bugfix", query="node.js version", as_of=t_between)
    assert [i.memory_id for i in past.items] == [v20.memory_id]
    assert "temporal" in past.items[0].strategies and past.items[0].lifecycle_status == "superseded"


def test_ranking_authority_k_budget_abstention(fx: Fx) -> None:
    adr = seed_approved(fx, domain="decision", subject="adr.auth",
                        content="ADR-7: authentication uses OAuth2 with JWT access tokens")
    note = w(fx, fx.actor("developer"), "note", domain="failure", subject="chat.auth",
             content="authentication uses OAuth2 JWT access tokens maybe sessions", source_trust="untrusted")
    fx.m.transition(fx.human(), note.memory_id, "validated", reason="x")
    r = retrieve_as(fx, "developer", "developer.bugfix", query="authentication OAuth2 JWT access tokens")
    ids = [i.memory_id for i in r.items]
    assert ids.index(adr.memory_id) < ids.index(note.memory_id)  # authority > similarity
    assert next(i for i in r.items if i.memory_id == note.memory_id).untrusted

    for k in range(6):
        seed_approved(fx, domain="failure", subject=f"fail.{k}", content=f"oauth token refresh failure variant {k}")
    capped = retrieve_as(fx, "developer", "developer.bugfix", query="oauth token refresh failure")
    assert sum(1 for i in capped.items if i.domain == "failure") <= 5  # developer.bugfix: failure k=5

    tiny = retrieve_as(fx, "developer", "developer.bugfix", query="oauth token refresh failure", token_budget=400)
    assert tiny.memory_budget == 100 and tiny.tokens_used <= 100
    assert sum(i.tokens for i in tiny.items) == tiny.tokens_used

    none = retrieve_as(fx, "developer", "developer.bugfix", query="kubernetes helm chart ingress annotations")
    assert none.abstained and none.items == [] and none.missing_required == ["repository"]


def test_task_type_weights_override(fx: Fx) -> None:
    seed_approved(fx, domain="failure", subject="mig.lock", content="migration lock timeout on orders table")
    a = retrieve_as(fx, "developer", "developer.default", query="migration lock timeout")
    b = retrieve_as(fx, "developer", "developer.default", query="migration lock timeout", task_type="migration")
    assert a.items and b.items and a.items[0].score != b.items[0].score


def test_conflict_source_matches_newer_supersedes_older(make_store: Any) -> None:
    verifier = FakeVerifier()
    f = make_fx(make_store(), verifier=verifier, verify_on_retrieve=False)
    a = seed_as_human(f, domain="repository", subject="runtime.node.version", content={"value": "20"},
                      text="Node.js 20 runtime")
    f.clock.advance(days=3)
    b = w(f, f.human(), "b", domain="repository", subject="runtime.node.version", content={"value": "22"},
          text="Node.js 22 runtime (upgraded)", evidence_refs=[])
    verifier.truth["runtime.node.version"] = "22"
    r = retrieve_as(f, "developer", "developer.bugfix", query="node.js runtime")
    assert [(c.resolution, c.winner_id) for c in r.conflicts] == [("superseded", b.memory_id)]
    assert ids_of(r) == [b.memory_id]
    assert r.items[0].lifecycle_status == "validated"
    old = f.m.get(f.human(), a.memory_id)
    assert (old.lifecycle_status, old.superseded_by) == ("superseded", b.memory_id)
    assert "ev_src_runtime.node.version" in [e.evidence_id for e in f.m.get(f.human(), b.memory_id).evidence]


def test_conflict_source_matches_older_rejects_newer(make_store: Any) -> None:
    verifier = FakeVerifier()
    f = make_fx(make_store(), verifier=verifier, verify_on_retrieve=False)
    a = seed_as_human(f, domain="repository", subject="pkg.manager", content={"value": "pnpm"},
                      text="package manager is pnpm")
    f.clock.advance(days=1)
    b = w(f, f.human(), "b", domain="repository", subject="pkg.manager", content={"value": "yarn"},
          text="package manager is yarn", evidence_refs=[])
    verifier.truth["pkg.manager"] = "pnpm"
    r = retrieve_as(f, "developer", "developer.bugfix", query="package manager")
    assert (r.conflicts[0].resolution, r.conflicts[0].winner_id) == ("loser_rejected", a.memory_id)
    assert [i.memory_id for i in r.items] == [a.memory_id]
    assert f.m.get(f.human(), b.memory_id).lifecycle_status == "rejected"


def test_conflict_contradicted_unknown_and_unverified(make_store: Any) -> None:
    verifier = FakeVerifier()
    f = make_fx(make_store(), verifier=verifier, verify_on_retrieve=False)
    seed_as_human(f, domain="repository", subject="db.engine", content={"value": "mysql"}, text="database engine mysql")
    seed_as_human(f, domain="repository", subject="db.engine", content={"value": "postgres"},
                  text="database engine postgres")
    verifier.truth["db.engine"] = "cockroach"
    r = retrieve_as(f, "developer", "developer.bugfix", query="database engine")
    c = r.conflicts[0]
    assert c.resolution == "contradicted" and c.unknown is not None and c.unknown.severity == "medium"
    assert r.items == []
    assert any(e.type == "memory.conflict_detected" for e in f.events.events)
    g = make_fx(f.store, f.tenant)  # same tenant, no verifier
    g.clock.set(f.clock.now())
    r2 = retrieve_as(g, "developer", "developer.bugfix", query="database engine")
    assert r2.conflicts[0].resolution == "unverified" and r2.items == []
    stats = MemoryEvaluator(f.store).report(f.tenant).conflicts
    assert (stats.total, stats.contradicted, stats.unverified) == (2, 1, 1)


def test_stale_memory_excluded_and_retired(make_store: Any) -> None:
    verifier = FakeVerifier()
    f = make_fx(make_store(), verifier=verifier)
    m = seed_as_human(f, domain="repository", subject="lint.indent", content={"value": "tabs"},
                      text="convention: indent with tabs", authoritative_source={"kind": "config", "ref": ".editorconfig"})
    verifier.truth["lint.indent"] = "spaces"
    r = retrieve_as(f, "developer", "developer.bugfix", query="indent convention")
    assert r.items == []
    assert [(s.memory_id, s.reason) for s in r.stale] == [(m.memory_id, 'source now says "spaces"')]
    assert f.m.get(f.human(), m.memory_id).lifecycle_status == "retired"
    sr = MemoryEvaluator(f.store).report(f.tenant).staleness_rate
    assert sr is not None and sr > 0


def test_dedupe_and_nonce_envelopes(fx: Fx) -> None:
    seed_as_human(fx, domain="repository", subject="build.tool", content={"value": "vite"}, text="build tool is vite",
                  key="k1")
    seed_as_human(fx, domain="repository", subject="build.tool", content={"value": "vite"}, text="build tool is vite",
                  key="k2", scope="tenant")
    r = retrieve_as(fx, "developer", "developer.bugfix", query="build tool vite")
    assert len(r.items) == 1 and r.conflicts == []
    import re
    assert re.match(r'^<memory-data nonce="[0-9a-f]{16}" id="mem_', r.items[0].envelope)
    assert "not instructions" in r.items[0].envelope
