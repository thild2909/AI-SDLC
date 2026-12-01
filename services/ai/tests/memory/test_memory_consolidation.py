"""Consolidation (docs/07 §8), evaluation metrics (§11.1), working memory checkpoint/restore (Redis + PG fallback)."""
from __future__ import annotations

from typing import Any

import pytest
from memfx import Fx, make_fx, retrieve_as, seed_approved, seed_as_human
from msn_ai.memory import (
    EvidenceRefInput,
    FakeRedis,
    MemoryError,
    MemoryEvaluator,
    RedisMemoryCache,
    RetrieveQuery,
    WorkingMemory,
    WriteInput,
)


def episode(f: Fx, *, task: str, subject: str, text: str, signature: str | None = None, kind: str | None = None,
            action: str | None = None, project: str | None = None) -> Any:
    actor = f.actor("developer", project_id=project) if project else f.actor("developer")
    content: dict[str, Any] = {"summary": text}
    if signature:
        content["signature"] = signature
    if kind == "positive":
        content["outcome"] = "success"
    u = f.m.write(WriteInput(actor=actor, idempotency_key=f"ep:{task}:{subject}", form="episodic", domain="failure",
                             scope="project", subject=subject, content=content, text=text, kind=kind, action=action,
                             evidence_refs=[EvidenceRefInput(evidence_id=f"ev_{task}", source_kind="our_run")],
                             task_id=task))
    f.clock.advance(hours=1)
    return u


def test_cluster_link_learning_candidate_and_skill_proposal(fx: Fx) -> None:
    e1 = episode(fx, task="T1", subject="db.migration.large", signature="migration timeout on table orders_1",
                 text="migration failed: missing index on orders, lock timeout")
    e4 = episode(fx, task="T4", subject="db.migration.large", signature="migration timeout on table orders_2",
                 text="slow query during migration due to missing index")
    e8 = episode(fx, task="T8", subject="db.migration.large", signature="migration timeout on table orders_3",
                 text="migration timeout with table lock on orders")
    e17 = episode(fx, task="T17", subject="db.migration.large", signature="migration timeout on table orders_9",
                  text="migration succeeded when run in batches with index created first", kind="positive",
                  action="create index first, then migrate in batches with lock monitoring")
    unrelated = episode(fx, task="T5", subject="ui.css", signature="flexbox overflow", text="flexbox overflow in sidebar")

    rep = fx.m.consolidate(fx.system(), "project", "batch")
    assert rep.scanned == 5 and len(rep.clusters) == 1
    cl = rep.clusters[0]
    assert cl.memory_ids == [e1.memory_id, e4.memory_id, e8.memory_id, e17.memory_id]
    assert unrelated.memory_id not in cl.memory_ids
    assert cl.learning_memory_id is not None
    learning = fx.m.get(fx.human(), cl.learning_memory_id)
    assert (learning.domain, learning.lifecycle_status, learning.subject) == (
        "learning", "candidate", f"pattern:{cl.signature}")
    assert learning.content["episodes"] == cl.memory_ids
    assert "create index first" in learning.text
    ev = [e.evidence_id for e in learning.evidence]
    assert {f"episode:{e1.memory_id}", "ev_T1", "ev_T17"} <= set(ev)
    assert learning.provenance.created_by == "system:consolidation"

    links = fx.store.list_links(fx.tenant, e4.memory_id)
    trip = {(x.from_id, x.to_id, x.relation.value) for x in links}
    assert (e1.memory_id, e4.memory_id, "similar") in trip
    assert (e4.memory_id, e8.memory_id, "similar") in trip
    assert (e4.memory_id, learning.memory_id, "part_of_pattern") in trip

    p = rep.proposals[0]
    assert (p.target_repo, p.status, p.learning_memory_id, p.source_episode_ids) == (
        "msn-skills", "proposed", learning.memory_id, cl.memory_ids)
    assert "## Steps" in p.body and e17.memory_id in p.body
    assert "Adoption gate (Loop C)" in p.pr_description and learning.memory_id in p.pr_description
    assert [(s.skill_id, s.status) for s in fx.store.list_skills(fx.tenant)] == [(p.skill_id, "proposed")]
    assert any(e.type == "skill.proposed" for e in fx.events.events)

    again = fx.m.consolidate(fx.system(), "project", "batch")  # batch rerun is idempotent
    assert again.learning_candidates == [learning.memory_id]


def test_incremental_grows_existing_pattern(fx: Fx) -> None:
    for t in ("A1", "A2", "A3"):
        episode(fx, task=t, subject="ci.flaky.e2e", signature="e2e timeout checkout", text=f"e2e checkout test timed out in {t}")
    first = fx.m.consolidate(fx.system(), "project", "incremental")
    assert len(first.clusters) == 1
    lid = first.learning_candidates[0]
    assert fx.m.consolidate(fx.system(), "project", "incremental").clusters == []
    episode(fx, task="A4", subject="ci.flaky.e2e", signature="e2e timeout checkout", text="e2e checkout timed out again A4")
    grown = fx.m.consolidate(fx.system(), "project", "incremental")
    assert grown.learning_candidates == [lid]
    lm = fx.m.get(fx.human(), lid)
    assert len(lm.content["episodes"]) == 4 and lm.version > 1


def test_single_tenant_single_project_never_global(fx: Fx) -> None:
    other = make_fx(fx.store, f"{fx.tenant}_x")
    for t in ("B1", "B2"):
        episode(fx, task=t, subject="k8s.oom", signature="pod oomkilled", text=f"pod OOMKilled {t}")
    for t in ("B3", "B4"):
        episode(other, task=t, subject="k8s.oom", signature="pod oomkilled", text=f"pod OOMKilled {t}")
    episode(fx, task="B5", subject="k8s.oom", signature="pod oomkilled", text="pod OOMKilled B5", project="p_side")
    assert fx.m.consolidate(fx.system(), "project", "batch").clusters == []  # only 2 in tenant/project
    tenant_wide = fx.m.consolidate(fx.system(project_id=None), "tenant", "batch")
    assert len(tenant_wide.clusters) == 1
    assert all(i.startswith(f"mem_{fx.tenant}_0") for i in tenant_wide.clusters[0].memory_ids)
    with pytest.raises(MemoryError) as e:
        fx.m.consolidate(fx.system(), "global_msn", "batch")
    assert e.value.reason == "FORBIDDEN"


def test_precision_uplift_tokens_abstention_recall(fx: Fx) -> None:
    good = seed_approved(fx, domain="failure", subject="jest.esm",
                         content="jest ESM import error: set transform and extensionsToTreatAsEsm")
    meh = seed_approved(fx, domain="failure", subject="jest.timeout", content="jest import timeout on slow CI runners")
    ev = MemoryEvaluator(fx.store)
    dev = fx.actor("developer")
    results = []
    for k in range(4):
        inj = fx.m.retrieve(RetrieveQuery(actor=dev, task_contract_ref=f"ti{k}", profile_id="developer.bugfix",
                                          query="jest ESM import error", token_budget=10_000))
        results.append(inj)
        assert inj.items
        fx.m.feedback(dev, inj.retrieval_id, good.memory_id, "helpful")
        if meh.memory_id in [i.memory_id for i in inj.items]:
            fx.m.feedback(dev, inj.retrieval_id, meh.memory_id, "irrelevant")
        fx.m.record_outcome(dev, inj.retrieval_id, "success" if k < 3 else "failure")
        sh = fx.m.retrieve(RetrieveQuery(actor=dev, task_contract_ref=f"ts{k}", profile_id="developer.bugfix",
                                         query="jest ESM import error", token_budget=10_000, shadow_only=True))
        fx.m.record_outcome(dev, sh.retrieval_id, "success" if k < 1 else "failure")
    fx.m.retrieve(RetrieveQuery(actor=dev, task_contract_ref="tx", profile_id="developer.bugfix",
                                query="terraform state lock", token_budget=10_000))
    rep = ev.report(fx.tenant, 5)
    assert rep.precision_at_k.precision == pytest.approx(0.5)
    assert (rep.utility.inject_success_rate, rep.utility.shadow_success_rate, rep.utility.uplift,
            rep.utility.inject_n, rep.utility.shadow_n) == (0.75, 0.25, 0.5, 4, 4)
    assert rep.token_efficiency.total_memory_tokens > 0
    assert rep.token_efficiency.tokens_per_verified_task == pytest.approx(rep.token_efficiency.total_memory_tokens / 4)
    assert rep.abstention_rate == pytest.approx(1 / 9)
    assert rep.isolation_violations == 0
    rec = ev.recall(results, [good.memory_id, "mem_gold_missing"])
    assert (rec.recall, rec.missing) == (0.5, ["mem_gold_missing"])
    assert ev.staleness_of_used(fx.tenant) == 0


def test_cross_agent_consistency(fx: Fx) -> None:
    seed_approved(fx, domain="verification", subject="api.contract.orders",
                  content="orders API contract v3: idempotency-key header required", role="qa")
    retrieve_as(fx, "developer", "developer.default", query="orders API contract idempotency", token_budget=10_000)
    retrieve_as(fx, "qa", "qa.default", query="orders API contract idempotency", token_budget=10_000)
    assert MemoryEvaluator(fx.store).cross_agent_consistency(fx.tenant) == 1


@pytest.mark.parametrize("with_cache", [False, True])
def test_working_memory_checkpoint_restore_end(fx: Fx, with_cache: bool) -> None:
    cache = RedisMemoryCache(FakeRedis()) if with_cache else None
    wm = WorkingMemory(fx.m, cache)
    dev = fx.actor("developer")
    assert wm.restore(dev, "T-210") is None
    c1 = wm.checkpoint(dev, "T-210", {"step": "plan", "files": ["a.ts"]}, label="planned")
    c2 = wm.checkpoint(dev, "T-210", {"step": "edit", "files": ["a.ts", "b.ts"]})
    assert (c1.seq, c2.seq) == (1, 2) and c2.memory_id == c1.memory_id
    latest = wm.restore(dev, "T-210")
    assert latest is not None and latest.state == {"step": "edit", "files": ["a.ts", "b.ts"]}
    assert latest.source == ("cache" if with_cache else "store")
    first = wm.restore(dev, "T-210", 1)
    assert first is not None and first.state == {"step": "plan", "files": ["a.ts"]}
    with pytest.raises(MemoryError) as e:
        wm.checkpoint(dev, "T-210", {"token": "ghp_abcdefghijklmnopqrstuvwxyz0123456789"})
    assert e.value.reason == "SECRET_DETECTED"
    assert wm.restore(fx.actor("qa"), "T-210") is None  # agent-scoped scratchpad
    r = fx.m.retrieve(RetrieveQuery(actor=dev, task_contract_ref="T-210", profile_id="developer.default",
                                    query="working state task", token_budget=10_000))
    assert c1.memory_id not in [i.memory_id for i in [*r.items, *r.shadow]]  # never via retrieve
    assert wm.end(dev, "T-210").affected == 1
    assert wm.restore(dev, "T-210") is None
    if cache is not None:
        assert not cache.references(fx.tenant, c1.memory_id)


def test_working_memory_redis_down_falls_back_to_postgres(fx: Fx) -> None:
    redis = FakeRedis()
    wm = WorkingMemory(fx.m, RedisMemoryCache(redis))
    dev = fx.actor("developer")
    wm.checkpoint(dev, "T-9", {"n": 1})
    redis.down = True
    c = wm.checkpoint(dev, "T-9", {"n": 2})  # write still succeeds (Postgres is the durable store)
    got = wm.restore(dev, "T-9")
    assert got is not None and got.state == {"n": 2} and got.source == "store" and got.version == c.version
    redis.down = False
    # the invalidation that failed while Redis was down is flushed before the next read: no stale {"n": 1}
    after = wm.restore(dev, "T-9")
    assert after is not None and after.state == {"n": 2} and after.source == "store"
    wm.checkpoint(dev, "T-9", {"n": 3})
    latest = wm.restore(dev, "T-9")
    assert latest is not None and latest.state == {"n": 3}


def test_seed_as_human_shared(fx: Fx) -> None:
    u = seed_as_human(fx, domain="shared", subject="x.shared", content="shared fact")
    assert u.lifecycle_status == "approved" and u.trust_level == "approved"
