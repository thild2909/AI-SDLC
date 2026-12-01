"""Shared MemoryStore contract suite — runs against InMemory AND Postgres (integration), plus RLS proofs."""
from __future__ import annotations

from typing import Any

import psycopg
import pytest
from memfx import unique_tenant
from msn_ai.core.db import tenant_tx
from msn_ai.memory import HashingEmbedder, MemoryError, PgMemoryStore, SourceRef
from msn_ai.memory.store import (
    AddEvidence,
    AddLink,
    Audit,
    AuditEntry,
    ChangeInfo,
    EvidenceRow,
    HardDelete,
    InsertVersion,
    JobRecord,
    LinkRow,
    MemoryRow,
    MemoryStore,
    ProfileRecord,
    ProjectExact,
    ProjectVisible,
    RecordJob,
    RecordRetrieval,
    RetrievalRecord,
    RetrievalStats,
    SetFeedback,
    SetOutcome,
    SkillRecord,
    Touch,
    UnitFilter,
    UpsertSkill,
    UsageRecord,
    WithdrawEvidence,
)
from msn_ai.memory.text import tokenize
from msn_ai.memory.types import Provenance
from psycopg_pool import ConnectionPool

emb = HashingEmbedder(256)
T0 = "2026-01-01T00:00:00.000Z"


def row(tenant: str, mid: str, **o: Any) -> MemoryRow:
    text = o.pop("text", f"memory {mid}")
    subject = o.pop("subject", f"subj.{mid}")
    data: dict[str, Any] = {
        "memory_id": mid, "version": 1, "tenant_id": tenant, "project_id": "p1", "scope": "project", "form": "semantic",
        "domain": "repository", "subject": subject, "content": {"v": mid}, "text": text,
        "provenance": Provenance(created_by="agent:dev", method="agent"), "trust_level": "internal",
        "lifecycle_status": "candidate", "injection_mode": "shadow", "classification": "internal", "access_roles": [],
        "valid_from": T0, "retention_policy": "default", "created_at": T0, "updated_at": T0, "support_count": 0, "sensitivity": [],
        "flags": [], "content_hash": f"h_{mid}", "indexed": True, "embedding": emb.embed_one(f"{subject} {text}"),
        "change": ChangeInfo(by="agent:dev", reason="write", kind="write")}
    data.update(o)
    return MemoryRow.model_validate(data)


def ins(r: MemoryRow, prev: int | None = None) -> InsertVersion:
    return InsertVersion(row=r, expected_prev_version=prev)


def ev(t: str, mid: str, eid: str, kind: str = "ci") -> EvidenceRow:
    return EvidenceRow(tenant_id=t, memory_id=mid, evidence_id=eid, source_kind=kind, added_at=T0)


@pytest.fixture
def s(make_store: Any) -> MemoryStore:
    store: MemoryStore = make_store()
    return store


def conflict(exc: pytest.ExceptionInfo[MemoryError], reason: str) -> bool:
    return exc.value.reason == reason


def test_versions_concurrency_idempotency(s: MemoryStore) -> None:
    t = unique_tenant("sc")
    s.apply(t, [ins(row(t, "m1", idempotency_key="k1"))])
    with pytest.raises(MemoryError) as e1:
        s.apply(t, [ins(row(t, "m1"))])
    assert e1.value.reason == "VERSION_CONFLICT"
    with pytest.raises(MemoryError) as e2:
        s.apply(t, [ins(row(t, "m2", idempotency_key="k1"))])
    assert e2.value.reason == "VERSION_CONFLICT"
    s.apply(t, [ins(row(t, "m1", version=2, lifecycle_status="validated", embedding="carry"), 1)])
    with pytest.raises(MemoryError) as e3:
        s.apply(t, [ins(row(t, "m1", version=2), 1)])
    assert e3.value.reason == "VERSION_CONFLICT"
    cur = s.get_current(t, "m1")
    assert cur is not None and cur.version == 2 and cur.lifecycle_status == "validated"
    v1 = s.get_version(t, "m1", 1)
    assert v1 is not None and v1.lifecycle_status == "candidate"
    assert [r.version for r in s.list_versions(t, "m1")] == [1, 2]
    idem = s.find_by_idempotency_key(t, "k1")
    assert idem is not None and idem.version == 2
    hits = s.search_vector(t, UnitFilter(), emb.embed_one("subj.m1 memory m1"), 5)  # embedding carried over
    assert hits[0].memory_id == "m1" and hits[0].score > 0.99


def test_batches_are_atomic(s: MemoryStore) -> None:
    t = unique_tenant("sc")
    s.apply(t, [ins(row(t, "a"))])
    with pytest.raises(MemoryError):
        s.apply(t, [ins(row(t, "b")), ins(row(t, "a"))])
    assert s.get_current(t, "b") is None


def test_round_trips_all_fields(s: MemoryStore) -> None:
    t = unique_tenant("sc")
    r = row(t, "full", cue="when x", action="do y", kind="caution", confidence=0.7,
            authoritative_source=SourceRef(kind="file", ref="package.json", key="engines.node"),
            access_roles=["qa", "developer"], valid_until="2026-06-01T00:00:00.000Z", sensitivity=["pii"],
            flags=["redacted_pii"], provenance=Provenance(created_by="agent:dev", agent_run_id="ar_1", task_id="t_9",
                                                          method="agent"),
            revalidate_at="2026-01-08T00:00:00.000Z", request_hash="rq", idempotency_key="idem",
            classification="confidential")
    s.apply(t, [ins(r)])
    got = s.get_current(t, "full")
    assert got is not None
    assert got.model_dump(exclude={"embedding"}) == r.model_copy(update={"support_count": 0}).model_dump(
        exclude={"embedding"})


def test_filters(s: MemoryStore) -> None:
    t = unique_tenant("sc")
    s.apply(t, [
        ins(row(t, "p1row")),
        ins(row(t, "p2row", project_id="p2")),
        ins(row(t, "tenantrow", project_id=None, scope="tenant")),
        ins(row(t, "expired", valid_until="2026-01-05T00:00:00.000Z", lifecycle_status="approved")),
        ins(row(t, "src", authoritative_source=SourceRef(kind="file", ref=".nvmrc"),
                provenance=Provenance(created_by="x", task_id="task7", method="agent"))),
        ins(row(t, "forgot", forgotten_at=T0, indexed=False, embedding=None)),
    ])

    def ids(f: UnitFilter) -> list[str]:
        return sorted(r.memory_id for r in s.query(t, f))

    assert ids(UnitFilter(project=ProjectVisible("p1"))) == ["expired", "p1row", "src", "tenantrow"]
    assert ids(UnitFilter(project=ProjectVisible(None))) == ["tenantrow"]
    assert ids(UnitFilter(project=ProjectExact("p2"))) == ["p2row"]
    assert ids(UnitFilter(statuses=["approved"])) == ["expired"]  # type: ignore[list-item]
    assert ids(UnitFilter(valid_at="2026-01-10T00:00:00.000Z", project=ProjectExact("p1"))) == ["p1row", "src"]
    assert ids(UnitFilter(expired_at="2026-01-10T00:00:00.000Z")) == ["expired"]
    assert ids(UnitFilter(source_ref=("file", ".nvmrc"))) == ["src"]
    assert ids(UnitFilter(task_id="task7")) == ["src"]
    assert ids(UnitFilter(include_forgotten=True, ids=["forgot"])) == ["forgot"]
    assert ids(UnitFilter(ids=["forgot"])) == []
    assert ids(UnitFilter(unused_since="2026-01-02T00:00:00.000Z", ids=["p1row"])) == ["p1row"]
    s.apply(t, [Touch(memory_ids=["p1row"], at="2026-01-03T00:00:00.000Z")])
    assert ids(UnitFilter(unused_since="2026-01-02T00:00:00.000Z", ids=["p1row"])) == []
    assert ids(UnitFilter(revalidate_due="2026-02-01T00:00:00.000Z")) == []
    assert len(s.query(t, UnitFilter(limit=2))) == 2


def test_lexical_and_vector_search(s: MemoryStore) -> None:
    t = unique_tenant("sc")
    s.apply(t, [
        ins(row(t, "jwt", text="JWT clock skew breaks token validation in auth middleware")),
        ins(row(t, "css", text="Tailwind classes for the dashboard grid")),
        ins(row(t, "auth2", text="auth middleware order matters", domain="failure")),
        ins(row(t, "hidden", text="auth middleware secret", indexed=False, embedding=None)),
    ])
    hits = s.search_text(t, UnitFilter(), tokenize("auth middleware jwt"), 10)
    assert [h.memory_id for h in hits] == ["jwt", "auth2"]
    assert [h.memory_id for h in s.search_text(t, UnitFilter(domains=["failure"]),  # type: ignore[list-item]
                                               tokenize("auth middleware"), 10)] == ["auth2"]
    assert s.search_text(t, UnitFilter(), [], 10) == []
    v = s.search_vector(t, UnitFilter(), emb.embed_one("JWT token validation auth middleware"), 10)
    assert v[0].memory_id == "jwt"
    assert "hidden" not in [h.memory_id for h in v]


def test_evidence_support_and_withdrawal(s: MemoryStore) -> None:
    t = unique_tenant("sc")
    s.apply(t, [ins(row(t, "e1")), AddEvidence(rows=[ev(t, "e1", "ev1"), ev(t, "e1", "ev2", "repo")]),
                ins(row(t, "e2")), AddEvidence(rows=[ev(t, "e2", "ev1")])])
    c1 = s.get_current(t, "e1")
    assert c1 is not None and c1.support_count == 2
    assert s.memories_by_evidence(t, "ev1") == ["e1", "e2"]
    s.apply(t, [WithdrawEvidence(evidence_id="ev1", at="2026-01-02T00:00:00.000Z", reason="flaky")])
    assert (s.get_current(t, "e1") or c1).support_count == 1
    assert (s.get_current(t, "e2") or c1).support_count == 0
    s.apply(t, [AddEvidence(rows=[ev(t, "e2", "ev1")])])  # re-adding never resurrects
    assert (s.get_current(t, "e2") or c1).support_count == 0
    e = next(x for x in s.list_evidence(t, "e1") if x.evidence_id == "ev1")
    assert e.withdrawn_at == "2026-01-02T00:00:00.000Z" and e.withdraw_reason == "flaky"
    s.apply(t, [ins(row(t, "e1", version=2), 1)])
    assert (s.get_current(t, "e1") or c1).support_count == 1


def test_links_retrievals_usage_audit_skills_jobs(s: MemoryStore) -> None:
    t = unique_tenant("sc")
    link = LinkRow(tenant_id=t, from_id="l1", to_id="l2", relation="similar", created_at=T0)
    s.apply(t, [ins(row(t, "l1")), ins(row(t, "l2")), AddLink(link=link), AddLink(link=link)])
    assert s.list_links(t, "l2") == [link]
    stats = RetrievalStats(candidates=1, eligible=1, returned=1, tokens=10, memory_budget=100)
    s.apply(t, [RecordRetrieval(
        record=RetrievalRecord(retrieval_id="r1", tenant_id=t, principal="agent:dev", role="developer",
                               profile_id="developer.default@1", mode="inject", abstained=False, conflicts=[],
                               stats=stats, created_at=T0),
        usage=[UsageRecord(tenant_id=t, retrieval_id="r1", memory_id="l1", memory_version=1, mode="inject", rank=1,
                           score=0.8, tokens=10)])])
    s.apply(t, [SetFeedback(retrieval_id="r1", memory_id="l1", signal="helpful"),
                SetOutcome(retrieval_id="r1", outcome="success")])
    with pytest.raises(MemoryError) as e:
        s.apply(t, [SetFeedback(retrieval_id="r1", memory_id="nope", signal="helpful")])
    assert e.value.reason == "NOT_FOUND"
    assert s.list_usage(t, retrieval_id="r1") == [UsageRecord(
        tenant_id=t, retrieval_id="r1", memory_id="l1", memory_version=1, mode="inject", rank=1, score=0.8, tokens=10,
        feedback="helpful", task_outcome="success")]
    rr = s.get_retrieval(t, "r1")
    assert rr is not None and rr.task_outcome == "success" and rr.stats == stats
    s.apply(t, [Audit(entry=AuditEntry(tenant_id=t, audit_id="a1", action="write", principal="p", memory_ids=["l1"],
                                       detail={"x": 1}, at=T0))])
    a = s.list_audit(t)[0]
    assert a.audit_id == "a1" and a.memory_ids == ["l1"] and a.detail == {"x": 1}
    s.apply(t, [UpsertSkill(skill=SkillRecord(tenant_id=t, skill_id="playbook/x", version="p1", tenant_scope=t,
                                              git_ref="refs/heads/x", signature="sig", description="d", entry_tokens=5,
                                              status="proposed", created_at=T0))])
    assert [x.skill_id for x in s.list_skills(t)] == ["playbook/x"]
    s.apply(t, [RecordJob(job=JobRecord(tenant_id=t, job_id="j1", scope="project", project_id="p1", mode="batch",
                                        watermark=T0, started_at=T0, finished_at=T0))])
    j = s.last_job(t, "project", "p1")
    assert j is not None and j.job_id == "j1"
    assert s.last_job(t, "tenant") is None


def test_hard_delete_and_soft_purge(s: MemoryStore) -> None:
    t = unique_tenant("sc")
    s.apply(t, [ins(row(t, "h1", idempotency_key="kh")), ins(row(t, "h2")), AddEvidence(rows=[ev(t, "h1", "evh")]),
                AddLink(link=LinkRow(tenant_id=t, from_id="h2", to_id="h1", relation="similar", created_at=T0))])
    p = s.presence(t, "h1")
    assert (p.structured, p.text, p.vector, p.evidence, p.links, p.usage) == (True, True, True, True, True, False)
    s.apply(t, [HardDelete(memory_ids=["h1"])])
    assert s.presence(t, "h1").where() == []
    assert s.find_by_idempotency_key(t, "kh") is None
    s.apply(t, [ins(row(t, "h2", version=2, indexed=False, embedding=None, forgotten_at=T0), 1)])
    p2 = s.presence(t, "h2")
    assert not p2.text and not p2.vector and p2.structured


def test_tenant_isolation_at_store_level(s: MemoryStore) -> None:
    a, b = unique_tenant("iso"), unique_tenant("iso")
    s.apply(a, [ins(row(a, "shared-id", text="tenant a secret plan"))])
    assert s.get_current(b, "shared-id") is None
    assert s.query(b, UnitFilter()) == []
    assert s.search_text(b, UnitFilter(), tokenize("secret plan"), 10) == []
    assert s.search_vector(b, UnitFilter(), emb.embed_one("tenant a secret plan"), 10) == []
    with pytest.raises(MemoryError) as e:
        s.apply(b, [ins(row(a, "x"))])
    assert e.value.reason == "CROSS_TENANT"
    s.apply(b, [ins(row(b, "shared-id", text="tenant b"))])  # same id may exist independently
    cur = s.get_current(a, "shared-id")
    assert cur is not None and cur.text == "tenant a secret plan"


def test_profiles_global_visible_tenant_private(s: MemoryStore) -> None:
    a, b = unique_tenant("pr"), unique_tenant("pr")
    s.save_profiles("global_msn", [ProfileRecord(tenant_id="global_msn", profile_id=f"pyt_g.{a}", version=1,
                                                 definition={"x": 1}, status="active")])
    s.save_profiles(a, [ProfileRecord(tenant_id=a, profile_id=f"own.{a}", version=1, definition={}, status="active")])
    seen_b = [p.profile_id for p in s.list_profiles(b)]
    assert f"pyt_g.{a}" in seen_b
    assert f"own.{a}" not in seen_b
    assert f"own.{a}" in [p.profile_id for p in s.list_profiles(a)]


# ---------------------------------------------------------------- Postgres-only: Row Level Security proofs
TABLES = ["memory_units", "memory_evidence", "memory_links", "retrievals", "memory_usage", "requirement_profiles",
          "skills_index", "audit_log", "consolidation_jobs"]


@pytest.mark.integration
def test_rls_enabled_with_policy_on_every_memory_table(pg_pool: ConnectionPool) -> None:
    with pg_pool.connection() as c:
        rows = c.execute("""SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                            WHERE n.nspname = 'memory' AND c.relkind = 'r'""").fetchall()
        rls = {r["relname"]: r["relrowsecurity"] for r in rows}  # type: ignore[call-overload]
        pol = c.execute("""SELECT tablename FROM pg_policies WHERE schemaname = 'memory'
                           AND policyname = 'tenant_isolation'""").fetchall()
    for tb in TABLES:
        assert rls.get(tb) is True, tb
    assert {p["tablename"] for p in pol} >= set(TABLES)  # type: ignore[call-overload]


@pytest.mark.integration
def test_rls_raw_sql_under_other_tenant_sees_nothing(pg_pool: ConnectionPool) -> None:
    a, b = unique_tenant("rls"), unique_tenant("rls")
    st = PgMemoryStore(pg_pool)
    st.apply(a, [ins(row(a, "rls1")), AddEvidence(rows=[ev(a, "rls1", "e")])])
    for tb in ("memory_units", "memory_evidence"):
        with tenant_tx(b, pg_pool) as c:
            assert c.execute(f"SELECT * FROM memory.{tb}").fetchall() == [], tb
        with tenant_tx(a, pg_pool) as c:
            assert len(c.execute(f"SELECT * FROM memory.{tb}").fetchall()) > 0, tb
    with pytest.raises(psycopg.errors.InsufficientPrivilege), tenant_tx(b, pg_pool) as c:
        c.execute("INSERT INTO memory.memory_links (tenant_id, from_id, to_id, relation) VALUES (%s,'x','y','similar')",
                  (a,))
    with tenant_tx(b, pg_pool) as c:  # updates of other tenants' rows silently affect nothing
        assert c.execute("UPDATE memory.memory_units SET text = 'pwned' RETURNING memory_id").fetchall() == []
    cur = st.get_current(a, "rls1")
    assert cur is not None and cur.text != "pwned"


@pytest.mark.integration
def test_pg_store_refuses_wrong_embedding_dimension(pg_pool: ConnectionPool) -> None:
    t = unique_tenant("dim")
    with pytest.raises(MemoryError) as e:
        PgMemoryStore(pg_pool).apply(t, [ins(row(t, "d1", embedding=[0.1] * 8))])
    assert e.value.reason == "INVALID_INPUT"
