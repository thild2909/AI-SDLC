"""Forgetting correctness across ALL stores (docs/07 §9, M11): Postgres rows + text index + pgvector + evidence + links +
usage log, the Redis working store, cached retrievals and cached context packages. Integration: compose PG + Redis."""
from __future__ import annotations

import uuid
from collections.abc import Iterator

import pytest
from memfx import make_fx, seed_approved
from msn_ai.context import AssembleInput, ContextEngine, HeuristicEstimator, ManagerMemoryRetriever
from msn_ai.core.settings import get_settings
from msn_ai.memory import (
    FakeRedis,
    MemoryEvaluator,
    PgMemoryStore,
    RedisMemoryCache,
    RetrieveQuery,
    SelectIds,
    WorkingMemory,
)
from psycopg_pool import ConnectionPool

pytestmark = pytest.mark.integration


@pytest.fixture
def redis_cache() -> Iterator[RedisMemoryCache]:
    import redis

    ns = f"msn:test:{uuid.uuid4().hex[:8]}"
    client = redis.Redis.from_url(get_settings().redis_url, decode_responses=True, socket_timeout=2,
                                  socket_connect_timeout=2)
    try:
        client.ping()
    except Exception as exc:  # noqa: BLE001
        pytest.skip(f"compose Redis unavailable: {exc}")
    cache = RedisMemoryCache(client, namespace=ns)
    yield cache
    for k in client.scan_iter(f"{ns}:*"):
        client.delete(k)


def test_forget_erases_postgres_vector_redis_and_context_packages(pg_pool: ConnectionPool,
                                                                  redis_cache: RedisMemoryCache) -> None:
    f = make_fx(PgMemoryStore(pg_pool))
    f.m.register_cache_invalidator(redis_cache)
    secret = seed_approved(f, domain="failure", subject="customer.initech.export",
                           content="Initech payroll export failed for Bill Lumbergh at Initech HQ")
    keep = seed_approved(f, domain="failure", subject="export.pagination", content="exports time out: paginate exports")
    f.m.link(f.human(), keep.memory_id, secret.memory_id, "similar")

    dev = f.actor("developer")
    r = f.m.retrieve(RetrieveQuery(actor=dev, task_contract_ref="T-1", profile_id="developer.bugfix",
                                   query="Initech payroll export failed", token_budget=10_000))
    assert secret.memory_id in [i.memory_id for i in r.items]
    redis_cache.put(f"ret:{r.retrieval_id}", f.tenant, [i.memory_id for i in r.items], r.model_dump_json())

    eng = ContextEngine(memory=ManagerMemoryRetriever(f.m), estimator=HeuristicEstimator(), package_cache=redis_cache)
    pkg = eng.assemble(AssembleInput.model_validate({
        "actor": dev, "task_contract_ref": "T-1", "agent_role": "developer", "context_profile": "standard",
        "token_budget": 16000, "adapter_instruction_delivery": "per_turn", "memory_query": "Initech payroll export",
        "task": {"task_id": "T-1", "goal": "Fix the payroll export", "acceptance": [{"ac_id": "AC1", "statement": "ok"}]},
        "policy": [{"ref": "policy://p", "text": "be safe"}]}))
    assert secret.memory_id in pkg.memory_ids and eng.cached_package(pkg.package_ref) is not None

    wm = WorkingMemory(f.m, redis_cache)
    cp = wm.checkpoint(dev, "T-1", {"note": "looking at Initech HQ export"})
    assert (wm.restore(dev, "T-1") or cp).source == "cache"

    pres = f.store.presence(f.tenant, secret.memory_id)
    assert pres.structured and pres.text and pres.vector and pres.evidence and pres.links and pres.usage

    res = f.m.forget(f.human(), SelectIds([secret.memory_id]), "erasure", False)
    assert res.hard and res.affected == 1
    probes = [
        f.m.retrieve(RetrieveQuery(actor=dev, task_contract_ref="T-2", profile_id="developer.bugfix",
                                   query="Initech payroll export failed", token_budget=10_000)),
        f.m.retrieve(RetrieveQuery(actor=dev, task_contract_ref="T-2", profile_id="developer.bugfix",
                                   subjects=["customer.initech.export"], token_budget=10_000)),
        f.m.retrieve(RetrieveQuery(actor=dev, task_contract_ref="T-2", profile_id="developer.bugfix",
                                   query="Initech payroll", as_of=secret.valid_from, token_budget=10_000)),
    ]
    check = MemoryEvaluator(f.store).forgetting_correctness(f.tenant, [secret.memory_id], probes, [redis_cache])
    assert (check.leak_rate, check.leaked) == (0, [])
    assert redis_cache.get(f"ret:{r.retrieval_id}") is None
    assert eng.cached_package(pkg.package_ref) is None
    assert keep.memory_id in [i.memory_id for i in probes[0].items]
    assert "Lumbergh" not in "".join(p.model_dump_json() for p in probes)
    audit = [a for a in f.store.list_audit(f.tenant) if a.action == "forget.hard"]
    assert audit and "Lumbergh" not in audit[0].model_dump_json()

    ended = wm.end(dev, "T-1")  # working memory: Postgres rows + Redis entry
    assert ended.affected == 1 and wm.restore(dev, "T-1") is None
    assert MemoryEvaluator(f.store).forgetting_correctness(f.tenant, [cp.memory_id], caches=[redis_cache]).leak_rate == 0


def test_working_memory_survives_redis_outage(pg_pool: ConnectionPool) -> None:
    down = FakeRedis()
    down.down = True  # (a refused loopback connect costs ~2 s per call on Windows; behaviour is identical)
    dead = RedisMemoryCache(down)
    f = make_fx(PgMemoryStore(pg_pool))
    wm = WorkingMemory(f.m, dead)
    dev = f.actor("developer")
    wm.checkpoint(dev, "T-7", {"step": 1})
    wm.checkpoint(dev, "T-7", {"step": 2})
    got = wm.restore(dev, "T-7")
    assert got is not None and got.state == {"step": 2} and got.source == "store"
    with pytest.raises(Exception):  # noqa: B017 - erasure must fail loudly when a cache cannot be invalidated
        f.m.forget(f.human(), SelectIds([got.memory_id]), "erasure", True)
    assert dead.pending_invalidations >= 1
    assert f.store.presence(f.tenant, got.memory_id).where() == []  # the stores themselves were still erased
