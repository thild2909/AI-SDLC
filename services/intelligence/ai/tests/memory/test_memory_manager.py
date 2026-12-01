"""MemoryManager invariants (docs/07 §6, §9, §10, §12) — both stores."""
from __future__ import annotations

from typing import Any

import pytest
from memfx import FakeVerifier, Fx, make_fx, retrieve_as, seed_approved, seed_as_human, w
from msn_ai.memory import (
    EvidenceRefInput,
    InMemoryContextCache,
    LifecycleStatus,
    MemoryError,
    MemoryEvaluator,
    SelectIds,
    SelectProject,
    SelectSubject,
    SelectTenant,
    Sensitivity,
    SourceRef,
)
from msn_ai.memory.store import UnitFilter


def reason(exc: pytest.ExceptionInfo[MemoryError]) -> str:
    return exc.value.reason


def raises(r: str) -> Any:
    class _Ctx:
        def __enter__(self) -> None:
            return None

        def __exit__(self, et: object, ev: object, tb: object) -> bool:
            assert isinstance(ev, MemoryError), f"expected MemoryError({r}), got {ev!r}"
            assert ev.reason == r, f"expected {r}, got {ev.reason}: {ev}"
            return True
    return _Ctx()


# ---------------------------------------------------------------- write
def test_write_creates_candidate_with_provenance_evidence_audit_event(fx: Fx) -> None:
    u = w(fx, fx.actor("developer"), "k1", form="episodic", domain="failure", subject="auth.jwt.clock_skew",
          content={"signature": "jwt clock skew", "fix": "allow 30s leeway"}, kind="negative",
          evidence_refs=["ev_ci_1", EvidenceRefInput(evidence_id="ev_run_2", source_kind="our_run")], task_id="t_42")
    assert (u.lifecycle_status, u.version, u.trust_level, u.injection_mode, u.project_id, u.support_count) == (
        "candidate", 1, "internal", "shadow", fx.project, 2)
    assert u.provenance.model_dump() == {"created_by": "agent:developer", "agent_run_id": "ar_developer",
                                         "task_id": "t_42", "method": "agent"}
    assert sorted(e.evidence_id for e in u.evidence) == ["ev_ci_1", "ev_run_2"]
    assert "jwt clock skew" in u.text
    assert [e.type for e in fx.events.events] == ["memory.candidate_created"]
    assert [a.action for a in fx.store.list_audit(fx.tenant)] == ["write"]


def test_rule_extractors_create_observed_with_system_trust(make_store: Any) -> None:
    f = make_fx(make_store(), rule_extractors=["failure-signature@1"])
    u = w(f, f.system(), "r1", form="episodic", domain="failure", subject="build.oom", content="OOM in vite build",
          evidence_refs=["ev1"], extractor="failure-signature@1")
    assert (u.lifecycle_status, u.trust_level, u.provenance.method) == ("observed", "system", "rule:failure-signature@1")
    with raises("FORBIDDEN"):
        w(f, f.system(), "r2", form="episodic", domain="failure", subject="x", content="x", extractor="llm")


def test_idempotent_by_key_and_mismatch_rejected(fx: Fx) -> None:
    kw: dict[str, Any] = {"domain": "failure", "subject": "s", "content": {"a": 1}, "evidence_refs": ["e1"]}
    a = w(fx, fx.actor("developer"), "same", **kw)
    b = w(fx, fx.actor("developer"), "same", **kw)
    assert b.memory_id == a.memory_id and b.version == 1
    with raises("IDEMPOTENCY_MISMATCH"):
        w(fx, fx.actor("developer"), "same", **{**kw, "content": {"a": 2}})


def test_value_filter_reuses_identical_active_fact(fx: Fx) -> None:
    kw: dict[str, Any] = {"domain": "failure", "subject": "db.lock", "content": {"cause": "long tx"}}
    a = w(fx, fx.actor("developer"), "a", evidence_refs=["e1"], **kw)
    b = w(fx, fx.actor("developer"), "b", evidence_refs=["e2"], **kw)
    assert b.memory_id == a.memory_id and b.support_count == 2


def test_role_writable_domains(fx: Fx) -> None:
    with raises("DOMAIN_NOT_WRITABLE"):
        w(fx, fx.actor("developer"), "x", domain="decision", subject="adr", content="use kafka", evidence_refs=[])
    with raises("DOMAIN_NOT_WRITABLE"):
        w(fx, fx.actor("qa"), "y", domain="environment", subject="env", content="x", evidence_refs=[])
    assert w(fx, fx.actor("architect"), "z", domain="decision", subject="adr", content="use kafka",
             evidence_refs=[]).lifecycle_status == "candidate"
    assert w(fx, fx.human(), "h", domain="organization", scope="tenant", subject="std", content="lint strict",
             evidence_refs=[]).project_id is None


def test_governance_secrets_pii_tenancy_evidence(make_store: Any) -> None:
    store = make_store()
    multi = make_fx(store, run_tenancy=type("R", (), {"tenants_touched": lambda self, a: ["x", "y"]})())
    f = make_fx(store)

    def wr(key: str, **o: Any) -> Any:
        kw: dict[str, Any] = {"domain": "failure", "subject": "s", "content": "c"}
        kw.update(o)
        return w(f, f.actor("developer"), key, **kw)

    with raises("SECRET_DETECTED"):
        wr("s1", content="set AWS key AKIAIOSFODNN7EXAMPLE in env")
    red = wr("s2", content="token ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked",
             sensitivity=Sensitivity(classification="confidential"))
    assert "ghp_" not in red.text and "redacted_secret" in red.flags and "secret" in red.sensitivity
    pii = wr("p1", content={"owner": "escalate to jane@acme.io"}, subject="oncall")
    assert "[REDACTED:email]" in str(pii.content)
    with raises("PII_DETECTED"):
        wr("p2", content="jane@acme.io", sensitivity=Sensitivity(classification="public"), subject="p")
    with raises("MULTI_TENANT_RUN"):
        wr("mt1", run_tenants=[f.tenant, "other_tenant"])
    with raises("MULTI_TENANT_RUN"):
        w(multi, multi.actor("developer"), "mt", domain="failure", subject="s", content="c")
    with raises("EVIDENCE_REQUIRED"):
        wr("ev1", form="episodic", domain="task", evidence_refs=[])
    with raises("EVIDENCE_REQUIRED"):
        wr("ev2", domain="learning", evidence_refs=[])
    with raises("FORBIDDEN"):
        wr("g", scope="global_msn")


def test_ttl_and_revalidation_defaults(fx: Fx) -> None:
    s = w(fx, fx.actor("qa"), "s", form="sensory", domain="verification", subject="log", content="build log ref s3://x",
          evidence_refs=[])
    assert s.valid_until == "2026-03-31T00:00:00.000Z" and s.retention_policy == "ttl:30d"
    e = w(fx, fx.actor("devops"), "e", domain="environment", subject="env.staging.region",
          content={"value": "eu-west-1"}, evidence_refs=[],
          authoritative_source=SourceRef(kind="iac", ref="infra/staging.tf"))
    assert e.retention_policy == "revalidate:7d"
    cur = fx.store.get_current(fx.tenant, e.memory_id)
    assert cur is not None and cur.revalidate_at == "2026-03-08T00:00:00.000Z"


# ---------------------------------------------------------------- get / update
def test_get_respects_visibility_and_versions(fx: Fx) -> None:
    u = w(fx, fx.actor("developer"), "g", domain="failure", subject="s", content="c", access_roles=["developer"])
    for a in (fx.actor("qa"), fx.actor("developer", project_id="p_other"), fx.actor("developer", tenant_id="else")):
        with raises("NOT_FOUND"):
            fx.m.get(a, u.memory_id)
    fx.m.update(fx.actor("developer"), u.memory_id, 1, {"content": "c2"}, "fix")
    assert fx.m.get(fx.actor("developer"), u.memory_id, 1).content == "c"
    assert fx.m.get(fx.actor("developer"), u.memory_id).content == "c2"
    assert [v.version for v in fx.m.history(fx.actor("developer"), u.memory_id)] == [1, 2]


def test_update_optimistic_concurrency_and_immutables(fx: Fx) -> None:
    dev = fx.actor("developer")
    u = w(fx, dev, "u", domain="failure", subject="s", content="v1")
    assert fx.m.update(dev, u.memory_id, 1, {"content": "v2"}, "r").version == 2
    with raises("VERSION_CONFLICT"):
        fx.m.update(dev, u.memory_id, 1, {"content": "v3"}, "stale")
    for patch in ({"lifecycle_status": "approved"}, {"tenant_id": "x"}, {"domain": "decision"},
                  {"provenance": {"created_by": "x", "method": "y"}}):
        with raises("IMMUTABLE_FIELD"):
            fx.m.update(dev, u.memory_id, 2, patch, "r")
    with raises("FORBIDDEN"):
        fx.m.update(dev, u.memory_id, 2, {"trust_level": "system"}, "r")
    with raises("SECRET_DETECTED"):
        fx.m.update(dev, u.memory_id, 2, {"content": "AKIAIOSFODNN7EXAMPLE"}, "r")
    ok = fx.m.update(dev, u.memory_id, 2, {"confidence": 0.4, "access_roles": ["developer", "qa"]}, "meta")
    assert (ok.version, ok.confidence, ok.access_roles) == (3, 0.4, ["developer", "qa"])


def test_validated_content_is_immutable(fx: Fx) -> None:
    u = seed_approved(fx, domain="decision", subject="adr.12", content="Use Stripe")
    with raises("IMMUTABLE_FIELD"):
        fx.m.update(fx.human(), u.memory_id, u.version, {"content": "Use Adyen"}, "r")
    assert fx.m.update(fx.human(), u.memory_id, u.version, {"injection_mode": "off"}, "pause").injection_mode == "off"


# ---------------------------------------------------------------- transition
def test_transitions_enforced_and_idempotent(fx: Fx) -> None:
    u = w(fx, fx.actor("developer"), "t", domain="failure", subject="s", content="c")
    with raises("ILLEGAL_TRANSITION"):
        fx.m.transition(fx.human(), u.memory_id, "approved", reason="skip")
    with raises("ILLEGAL_TRANSITION"):
        fx.m.transition(fx.human(), u.memory_id, "superseded", reason="x")
    o = fx.m.transition(fx.actor("developer"), u.memory_id, "observed", reason="seen twice")
    again = fx.m.transition(fx.actor("developer"), u.memory_id, "observed", reason="seen twice")
    assert again.version == o.version
    assert fx.m.transition(fx.actor("developer"), u.memory_id, "rejected", reason="noise").lifecycle_status == "rejected"
    with raises("ILLEGAL_TRANSITION"):
        fx.m.transition(fx.human(), u.memory_id, "validated", reason="x")


def test_promotion_requires_evidence_and_human_approval(fx: Fx) -> None:
    arch = fx.actor("architect")
    u = w(fx, arch, "p", domain="decision", subject="adr.7", content="OAuth2 + JWT", evidence_refs=[])
    with raises("EVIDENCE_REQUIRED"):
        fx.m.transition(arch, u.memory_id, "validated", reason="x")
    v = fx.m.transition(arch, u.memory_id, "validated", [EvidenceRefInput(evidence_id="ev_adr7", source_kind="repo")],
                        "ADR merged")
    assert (v.lifecycle_status, v.injection_mode, v.support_count) == ("validated", "inject", 1)
    with raises("APPROVAL_REQUIRES_HUMAN"):
        fx.m.transition(arch, u.memory_id, "approved", reason="self-approve")
    a = fx.m.transition(fx.human(), u.memory_id, "approved", reason="owner review")
    assert (a.lifecycle_status, a.trust_level) == ("approved", "approved")
    trail = fx.m.explain(fx.human(), u.memory_id)
    assert trail.approved_by == "human:owner"
    assert [h.lifecycle_status for h in trail.history] == ["candidate", "validated", "approved"]


def test_untrusted_needs_independent_evidence(fx: Fx) -> None:
    u = w(fx, fx.actor("developer"), "u", domain="failure", subject="readme.claim", content="README says retries are safe",
          evidence_refs=[EvidenceRefInput(evidence_id="ev_readme", source_kind="repo")], source_trust="untrusted")
    assert u.trust_level == "untrusted"
    fx.clock.advance(minutes=5)
    fx.m.transition(fx.human(), u.memory_id, "validated", reason="looks right")
    with raises("UNTRUSTED_PROMOTION"):
        fx.m.transition(fx.human(), u.memory_id, "approved", reason="r")
    with raises("UNTRUSTED_PROMOTION"):
        fx.m.transition(fx.human(), u.memory_id, "approved",
                        [EvidenceRefInput(evidence_id="ev_model", source_kind="model_reasoning")], "r")
    a = fx.m.transition(fx.human(), u.memory_id, "approved",
                        [EvidenceRefInput(evidence_id="ev_ci_retry_test", source_kind="ci")], "CI proves it")
    assert a.lifecycle_status == "approved"


# ---------------------------------------------------------------- evidence withdrawal → retire
def test_withdrawal_auto_retires_at_zero_support(make_store: Any) -> None:
    inv = InMemoryContextCache()
    f = make_fx(make_store(), invalidators=[inv])
    lesson = w(f, f.actor("developer"), "l", domain="learning", subject="lesson.retry", cue="flaky e2e",
               action="retry once", content="retry flaky e2e once",
               evidence_refs=[EvidenceRefInput(evidence_id="ev_test_77", source_kind="ci")])
    cand = w(f, f.actor("developer"), "c", domain="failure", subject="other", content="x",
             evidence_refs=[EvidenceRefInput(evidence_id="ev_test_77", source_kind="ci")])
    f.m.transition(f.human(), lesson.memory_id, "validated", reason="shadow uplift")
    f.m.transition(f.human(), lesson.memory_id, "approved", reason="owner")
    inv.put("ctx1", f.tenant, [lesson.memory_id], "pkg")
    r = f.m.withdraw_evidence(f.human(), "ev_test_77", "test proved flaky")
    assert sorted(r.affected) == sorted([cand.memory_id, lesson.memory_id])
    assert r.retired == [lesson.memory_id]
    got = f.m.get(f.human(), lesson.memory_id)
    assert (got.lifecycle_status, got.support_count) == ("retired", 0)
    assert f.m.get(f.human(), cand.memory_id).lifecycle_status == "candidate"
    assert inv.get("ctx1") is None
    trail = f.m.explain(f.human(), lesson.memory_id)
    assert trail.evidence[0].evidence_id == "ev_test_77" and trail.evidence[0].withdraw_reason == "test proved flaky"
    assert trail.history[-1].kind == "retire"


def test_remaining_support_keeps_memory(fx: Fx) -> None:
    u = seed_approved(fx, domain="failure", subject="f1", content="x")
    fx.m.add_evidence(fx.human(), u.memory_id, [EvidenceRefInput(evidence_id="ev_extra", source_kind="ci")])
    assert fx.m.withdraw_evidence(fx.human(), "ev_extra", "reverted").retired == []
    assert fx.m.get(fx.human(), u.memory_id).lifecycle_status == "approved"


# ---------------------------------------------------------------- supersede / link / explain
def test_supersede_chain_validity_links_caches(make_store: Any) -> None:
    inv = InMemoryContextCache()
    f = make_fx(make_store(), invalidators=[inv])
    a = seed_approved(f, domain="decision", subject="adr.payments", content={"value": "Stripe"})
    b = seed_approved(f, domain="decision", subject="adr.payments", content={"value": "Adyen"})
    c = seed_approved(f, domain="decision", subject="adr.payments", content={"value": "Stripe v2"})
    inv.put("k", f.tenant, [a.memory_id, b.memory_id], "x")
    f.m.supersede(f.human(), a.memory_id, b.memory_id, "ADR-13 replaces ADR-12")
    assert inv.size == 0
    f.m.supersede(f.human(), a.memory_id, b.memory_id, "retry")  # idempotent
    f.m.supersede(f.human(), b.memory_id, c.memory_id, "ADR-14")
    old = f.m.get(f.human(), a.memory_id)
    assert (old.lifecycle_status, old.superseded_by, old.valid_until) == ("superseded", b.memory_id, b.valid_from)
    assert f.m.supersede_chain(f.human(), b.memory_id) == [a.memory_id, b.memory_id, c.memory_id]
    trail = f.m.explain(f.human(), b.memory_id)
    assert trail.supersedes == [a.memory_id] and trail.superseded_by == [c.memory_id]
    assert any(x.from_id == b.memory_id and x.to_id == a.memory_id and x.relation == "supersedes" for x in trail.links)
    with raises("INVALID_INPUT"):
        f.m.supersede(f.human(), c.memory_id, c.memory_id, "x")
    cand = w(f, f.actor("architect"), "cand", domain="decision", subject="adr.payments", content={"value": "PayPal"},
             evidence_refs=[])
    with raises("INVALID_INPUT"):
        f.m.supersede(f.human(), c.memory_id, cand.memory_id, "x")


def test_link_validates_and_is_idempotent(fx: Fx) -> None:
    dev = fx.actor("developer")
    a = w(fx, dev, "a", domain="failure", subject="a", content="a")
    b = w(fx, dev, "b", domain="failure", subject="b", content="b")
    fx.m.link(dev, a.memory_id, b.memory_id, "refines")
    fx.m.link(dev, a.memory_id, b.memory_id, "refines")
    assert len(fx.store.list_links(fx.tenant, a.memory_id)) == 1
    with raises("NOT_FOUND"):
        fx.m.link(dev, a.memory_id, "mem_missing", "similar")


def test_explain_answers_provenance_incl_usage(fx: Fx) -> None:
    u = seed_approved(fx, domain="failure", subject="jwt clock skew",
                      content="JWT clock skew: allow 30s leeway in auth middleware")
    r = retrieve_as(fx, "developer", "developer.bugfix", query="jwt clock skew auth middleware", token_budget=10_000)
    assert u.memory_id in [i.memory_id for i in r.items]
    t = fx.m.explain(fx.human(), u.memory_id)
    assert (t.created_by, t.agent_run_id, t.approved_by, t.support_count) == (
        "agent:developer", "ar_developer", "human:owner", 1)
    assert len(t.evidence) == 1
    assert [(x.retrieval_id, x.mode, x.role, x.principal) for x in t.usage] == [
        (r.retrieval_id, "inject", "developer", "agent:developer")]


# ---------------------------------------------------------------- forget
def test_hard_forget_everywhere(make_store: Any) -> None:
    inv = InMemoryContextCache()
    f = make_fx(make_store(), invalidators=[inv])
    u = seed_approved(f, domain="failure", subject="customer.acme.incident",
                      content="ACME outage root cause: expired TLS cert on lb-3")
    before = retrieve_as(f, "developer", "developer.bugfix", query="ACME outage TLS cert", token_budget=10_000)
    assert u.memory_id in [i.memory_id for i in before.items]
    inv.put("pkg", f.tenant, [u.memory_id], "context package")
    with raises("FORBIDDEN"):
        f.m.forget(f.actor("developer"), SelectIds([u.memory_id]), "erasure", True)
    res = f.m.forget(f.human(), SelectSubject("customer.acme.incident"), "erasure", False)
    assert (res.affected, res.hard) == (1, True)  # erasure is always physical
    assert inv.get("pkg") is None
    after = retrieve_as(f, "developer", "developer.bugfix", query="ACME outage TLS cert", token_budget=10_000)
    assert MemoryEvaluator(f.store).forgetting_correctness(f.tenant, [u.memory_id], [after], [inv]).leak_rate == 0
    with raises("NOT_FOUND"):
        f.m.get(f.human(), u.memory_id)
    audit = next(a for a in f.store.list_audit(f.tenant) if a.audit_id == res.audit_id)
    assert (audit.action, audit.reason, audit.memory_ids) == ("forget.hard", "erasure", [u.memory_id])
    assert "TLS" not in audit.model_dump_json()
    assert any(e.type == "memory.forgotten" for e in f.events.events)


def test_soft_forget_keeps_history_drops_indexes(fx: Fx) -> None:
    u = seed_approved(fx, domain="failure", subject="noisy", content="redis eviction storms during deploy")
    assert fx.m.forget(fx.human(), SelectIds([u.memory_id]), "rejection", False).hard is False
    row = fx.store.get_current(fx.tenant, u.memory_id)
    assert row is not None and row.lifecycle_status == "retired" and not row.indexed and row.forgotten_at
    r = retrieve_as(fx, "developer", "developer.bugfix", query="redis eviction deploy", token_budget=10_000)
    assert MemoryEvaluator(fx.store).soft_forgetting_correctness(fx.tenant, [u.memory_id], [r]).leak_rate == 0


def test_offboarding_and_project_bound(fx: Fx) -> None:
    seed_approved(fx, domain="failure", subject="a", content="a")
    other = w(fx, fx.actor("developer", project_id="p_two"), "o", domain="failure", subject="b", content="b")
    with raises("FORBIDDEN"):
        fx.m.forget(fx.human(), SelectProject("p_two"), "erasure", True)
    p = fx.m.forget(fx.human(project_id=None), SelectProject("p_two"), "erasure", True)
    assert p.memory_ids == [other.memory_id]
    with raises("INVALID_INPUT"):
        fx.m.forget(fx.human(), SelectTenant(), "erasure", True)
    t = fx.m.forget(fx.human(project_id=None), SelectTenant(), "offboarding", False)
    assert t.affected == 1
    assert fx.store.query(fx.tenant, UnitFilter(include_forgotten=True)) == []


# ---------------------------------------------------------------- feedback
def test_wrong_feedback_rejects_candidate_and_demotes_approved(fx: Fx) -> None:
    appr = seed_approved(fx, domain="failure", subject="npm ci cache", content="clear npm cache when ci install fails")
    cand = w(fx, fx.actor("developer"), "cand", domain="failure", subject="npm ci lockfile",
             content="npm ci install fails lockfile mismatch")
    for _ in range(2):
        r = retrieve_as(fx, "developer", "developer.bugfix", query="npm ci install fails", token_budget=10_000)
        assert appr.memory_id in [i.memory_id for i in r.items]
        assert cand.memory_id in [i.memory_id for i in r.shadow]
        fx.m.feedback(fx.actor("developer"), r.retrieval_id, appr.memory_id, "wrong")
        fx.m.feedback(fx.actor("developer"), r.retrieval_id, cand.memory_id, "wrong")
    assert fx.m.get(fx.human(), cand.memory_id).lifecycle_status == "rejected"
    g = fx.m.get(fx.human(), appr.memory_id)
    assert (g.lifecycle_status, g.injection_mode) == ("approved", "shadow") and "disputed" in g.flags
    with raises("NOT_FOUND"):
        fx.m.feedback(fx.actor("developer"), "ret_nope", appr.memory_id, "used")


# ---------------------------------------------------------------- revalidation, TTL, decay
def test_revalidation_hook(make_store: Any) -> None:
    verifier = FakeVerifier()
    f = make_fx(make_store(), verifier=verifier)
    node = seed_as_human(f, domain="repository", subject="runtime.node.version", content={"value": "20"},
                         authoritative_source={"kind": "file", "ref": ".nvmrc"})
    verifier.truth["runtime.node.version"] = "20"
    ok = f.m.on_authoritative_source_changed(f.system(), "file", ".nvmrc")
    assert ok.consistent == [node.memory_id]
    assert f.m.get(f.human(), node.memory_id).support_count == 2
    verifier.truth["runtime.node.version"] = "22"
    bad = f.m.on_authoritative_source_changed(f.system(), "file", ".nvmrc")
    assert bad.invalidated == [node.memory_id]
    assert f.m.get(f.human(), node.memory_id).lifecycle_status == "retired"


def test_sweep_ttl_revalidation_decay_archive_stale(make_store: Any) -> None:
    verifier = FakeVerifier()
    f = make_fx(make_store(), verifier=verifier)
    sensory = w(f, f.actor("qa"), "s", form="sensory", domain="verification", subject="raw.log", content="log ref",
                evidence_refs=[])
    env = seed_approved(f, domain="environment", subject="env.prod.replicas", content={"value": 3},
                        authoritative_source={"kind": "iac", "ref": "infra/prod.tf"})
    verifier.truth["env.prod.replicas"] = 5
    learning = seed_approved(f, domain="learning", subject="lesson.cache", content="warm caches before load tests")
    stale = w(f, f.actor("developer"), "stale", domain="failure", subject="never.validated", content="x")

    f.clock.advance(days=8)
    r1 = f.m.sweep(f.system())
    assert r1.revalidation.invalidated == [env.memory_id] and r1.expired == []
    f.clock.advance(days=25)  # day 33: sensory TTL passed, candidate > 30d
    r2 = f.m.sweep(f.system())
    assert r2.expired == [sensory.memory_id]
    assert f.store.get_current(f.tenant, sensory.memory_id) is None
    assert r2.rejected_stale == [stale.memory_id]
    f.clock.advance(days=30)  # day 63: learning unused > 60d → decayed
    r3 = f.m.sweep(f.system())
    assert r3.decayed == [learning.memory_id]
    assert f.m.get(f.human(), learning.memory_id).injection_mode == "shadow"
    f.clock.advance(days=30)  # day 93: > 90d → archived
    r4 = f.m.sweep(f.system())
    assert r4.archived == [learning.memory_id]
    assert f.m.get(f.human(), learning.memory_id).lifecycle_status == LifecycleStatus.RETIRED


def test_used_learning_does_not_decay(fx: Fx) -> None:
    learning = seed_approved(fx, domain="learning", subject="lesson.flaky", content="quarantine flaky e2e tests",
                             role="orchestrator")
    fx.clock.advance(days=50)
    r = retrieve_as(fx, "orchestrator", "orchestrator.default", query="flaky e2e tests quarantine", token_budget=10_000)
    assert learning.memory_id in [i.memory_id for i in r.items]
    fx.clock.advance(days=20)
    assert fx.m.sweep(fx.system()).decayed == []


def test_publish_profiles_persists_code_profiles(fx: Fx) -> None:
    n = fx.m.publish_profiles(fx.tenant)
    recs = [p for p in fx.store.list_profiles(fx.tenant) if p.tenant_id == fx.tenant]
    assert n == len(recs) >= 12
    bug = next(p for p in recs if p.profile_id == "developer.bugfix")
    assert bug.version == 3 and bug.definition["token_budget_share"] == 0.25
