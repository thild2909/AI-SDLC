"""Hybrid RAG, KnowledgeService facade and gRPC round trips."""
from __future__ import annotations

import shutil
from collections.abc import Iterator
from concurrent import futures
from pathlib import Path

import grpc
import pytest
from google.protobuf import json_format, struct_pb2
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2

from msn_ai.knowledge.codeintel import LocalFs, MemoryFs, index_repository
from msn_ai.knowledge.graph import KnowledgeGraph
from msn_ai.knowledge.grpc_service import KnowledgeDeps, register
from msn_ai.knowledge.memory_store import InMemoryKgStore
from msn_ai.knowledge.model import KgError
from msn_ai.knowledge.rag import BM25, CodeSearchIndex, HashingEmbedder, chunk_repository, tokenize
from msn_ai.knowledge.service import UNVERIFIED, KnowledgeService

FX = Path(__file__).parent / "fixtures"


def test_tokenize_and_hashing_embedder_deterministic() -> None:
    assert tokenize("getUserById snake_case") == ["getuserbyid", "get", "user", "by", "id", "snake_case", "snake",
                                                  "case"]
    e = HashingEmbedder(64)
    a, b = e.embed(["verify token"]), e.embed(["verify token"])
    assert a == b and len(a[0]) == 64 and abs(sum(x * x for x in a[0]) - 1.0) < 1e-9


def test_bm25_ranking_and_removal() -> None:
    bm = BM25()
    bm.add("a", "verify jwt token signature")
    bm.add("b", "list orders with pagination cursor")
    bm.add("c", "token bucket rate limiter")
    assert bm.search("jwt token", 2)[0][0] == "a"
    bm.remove("a")
    assert [d for d, _ in bm.search("jwt", 3)] == []
    assert len(bm) == 2


def test_hybrid_search_symbol_chunks_tenant_isolated_and_incremental() -> None:
    idx = CodeSearchIndex(HashingEmbedder(256))
    r = index_repository(LocalFs(FX / "ts-app"), "acme/ts-app")
    added, removed = idx.index_repository("t1", "acme/ts-app", r, LocalFs(FX / "ts-app"))
    assert added > 10 and removed == 0
    hits = idx.search("t1", "verify jwt token", k=3)
    assert hits and hits[0].symbol in {"TokenService.verify", "TokenService", "signToken"}
    assert all(h.kind in ("symbol", "file", "doc") for h in hits)
    assert idx.search("t1", "verify", k=5, kinds=["doc"]) == []
    # tenant isolation: another tenant sees nothing
    assert idx.search("t2", "verify jwt token", k=3) == []
    # incremental: re-index unchanged ⇒ nothing added/removed; changed file ⇒ only its chunks churn
    assert idx.index_repository("t1", "acme/ts-app", r, LocalFs(FX / "ts-app")) == (0, 0)
    files = {p: (FX / "ts-app" / p).read_text(encoding="utf-8") for p in ("package.json", "src/auth/jwt.ts")}
    files["README.md"] = "# Orders\nHow pagination works.\n## Auth\nJWT tokens are verified by TokenService.\n"
    r2 = index_repository(MemoryFs(files), "acme/ts-app")
    chunks = chunk_repository(r2, MemoryFs(files), "acme/ts-app", "t1")
    assert {c.kind for c in chunks} == {"symbol", "doc"}
    a2, rm2 = idx.upsert("t1", chunks, repo_id="acme/ts-app")
    assert a2 == 2 and rm2 > 0  # 2 doc sections new; removed files' chunks dropped; jwt.ts chunks unchanged
    docs = idx.search("t1", "how does pagination work", k=2, kinds=["doc"])
    assert docs and docs[0].path == "README.md"
    with pytest.raises(ValueError):
        idx.search("", "x")


@pytest.fixture
def svc() -> KnowledgeService:
    return KnowledgeService(KnowledgeGraph(InMemoryKgStore()), CodeSearchIndex(HashingEmbedder(128)))


def test_service_index_symbol_check_and_record_execution(svc: KnowledgeService, tmp_path: Path) -> None:
    repo = tmp_path / "ts-app"
    shutil.copytree(FX / "ts-app", repo)
    pkg = repo / "node_modules" / "jsonwebtoken"
    (pkg / "dist").mkdir(parents=True)
    (pkg / "dist" / "index.d.ts").write_text("export declare function sign(p: object, k: string): string;\n"
                                             "export declare function verify(t: string, k: string): object;\n")
    s = svc.index_repository("t1", "acme/ts-app", str(repo), project_id="p1", commit="abc123")
    assert s.files == 9 and s.endpoints == 6 and s.dependencies == 3 and s.parsed == 5
    assert s.project_map.startswith("# ts-app")
    again = svc.index_repository("t1", "acme/ts-app", str(repo))
    assert again.reused == 5 and again.parsed == 0 and again.chunks_added == 0
    # symbol_exists for failure attribution: in-repo symbol, symbol in the pinned package, hallucinated symbol
    assert svc.symbol_check("t1", "acme/ts-app", "TokenService.verify").exists is True
    ok = svc.symbol_check("t1", "acme/ts-app", "verify", package="jsonwebtoken")
    assert ok.exists is True and ok.locked_version == "9.0.2" and ok.package_declared is True
    bad = svc.symbol_check("t1", "acme/ts-app", "decodeComplete", package="jsonwebtoken")
    assert bad.exists is False and bad.locked_version == "9.0.2"
    unknown = svc.symbol_check("t1", "acme/ts-app", "x", package="vitest")
    assert unknown.exists is None and unknown.locations == [UNVERIFIED]
    assert svc.symbol_check("t1", "acme/ts-app", "", package="left-pad").exists is False
    with pytest.raises(KgError):
        svc.symbol_check("t2", "acme/ts-app", "TokenService")  # other tenant: not indexed
    # impact through KG populated by ingestion
    hits = svc.impact("t1", "module", "acme/ts-app:src/auth", kinds=["api_endpoint"])
    assert {h.node.identity_key for h in hits} >= {"svc:ts-app|POST|/login", "svc:ts-app|GET|/users/{}"}
    # execution evidence + anchors
    counts = svc.record_execution("t1", {
        "nodes": [{"kind": "task", "identity": {"ref": "T-1"}}, {"kind": "agent_run", "identity": {"ref": "ar1"}}],
        "edges": [{"from": {"kind": "task", "identity": {"ref": "T-1"}},
                   "to": {"kind": "agent_run", "identity": {"ref": "ar1"}}, "rel": "SPAWNS"},
                  {"from": {"kind": "agent_run", "identity": {"ref": "ar1"}},
                   "to": {"kind": "code_change", "identity": {"repo": "acme/ts-app", "sha": "c1"}}, "rel": "YIELDS"}],
        "anchors": [{"evidence": {"kind": "code_change", "identity": {"repo": "acme/ts-app", "sha": "c1"}},
                     "knowledge": {"kind": "module", "identity_key": "acme/ts-app:src/auth"}, "relation": "modifies"}],
    })
    assert counts == {"nodes": 2, "edges": 2, "anchors": 1}
    tr = svc.traceability("t1", "module", "acme/ts-app:src/auth")
    assert [n.identity_key for n in tr.tasks] == ["task:T-1"]
    with pytest.raises(KgError, match="only records evidence"):
        svc.record_execution("t1", {"nodes": [{"kind": "module", "identity": {"repo": "x", "path": "y"}}]})
    with pytest.raises(KgError) as e:
        svc.record_execution("t1", {"edges": [{"from": {"kind": "task", "identity": {"ref": "a"}},
                                               "to": {"kind": "task", "identity": {"ref": "b"}}, "rel": "CONTAINS"}]})
    assert e.value.code in ("POLICY_DENY", "BAD_INPUT")


@pytest.fixture
def stub(svc: KnowledgeService) -> Iterator[ai_pb2_grpc.KnowledgeServiceStub]:
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=4))
    names = list(register(server, KnowledgeDeps(svc)))
    assert names == ["msn.ai.v1.KnowledgeService"]
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    yield ai_pb2_grpc.KnowledgeServiceStub(ch)
    ch.close()
    server.stop(None)


def test_grpc_round_trip(stub: ai_pb2_grpc.KnowledgeServiceStub) -> None:
    scope = common_pb2.TenantScope(tenant_id="t1", project_id="p1")
    res = stub.IndexRepository(ai_pb2.IndexRequest(scope=scope, repo_path=str(FX / "php-app"), repo_id="acme/shop"))
    assert (res.files, res.endpoints, res.dependencies) == (6, 9, 3) and len(res.digest) == 64
    imp = stub.Impact(ai_pb2.ImpactRequest(scope=scope, node_kind="module", identity_key="acme/shop:app/Models",
                                           depth=3, kinds=["module", "api_endpoint"]))
    assert any(json_format.MessageToDict(n)["identity_key"] == "acme/shop:app/Http/Controllers" for n in imp.nodes)
    sym = stub.SymbolExists(ai_pb2.SymbolRequest(scope=scope, repo_id="acme/shop", symbol="App\\Models\\User::orders"))
    assert sym.exists and sym.locations[0].startswith("app/Models/User.php:")
    pkg = stub.SymbolExists(ai_pb2.SymbolRequest(scope=scope, repo_id="acme/shop", package="laravel/framework"))
    assert pkg.locked_version == "11.9.2"
    hits = stub.Search(ai_pb2.SearchRequest(scope=scope, query="user orders relation", k=3))
    assert hits.hits and json_format.MessageToDict(hits.hits[0])["path"].endswith(".php")
    tr = stub.Traceability(ai_pb2.TraceRequest(scope=scope, node_kind="api_endpoint",
                                               identity_key="svc:acme/shop|GET|/api/users"))
    assert json_format.MessageToDict(tr)["root"]["kind"] == "api_endpoint"
    payload = struct_pb2.Struct()
    payload.update({"scope": {"tenant_id": "t1"}, "nodes": [{"kind": "test_run", "identity": {"ref": "tr1"}}]})
    err = stub.RecordExecution(payload)
    assert err.code == common_pb2.ERROR_CODE_UNSPECIFIED and "nodes=1" in err.message
    bad = struct_pb2.Struct()
    bad.update({"nodes": []})
    assert stub.RecordExecution(bad).code == common_pb2.ERROR_CODE_BAD_INPUT
    with pytest.raises(grpc.RpcError) as e:
        stub.Impact(ai_pb2.ImpactRequest(scope=common_pb2.TenantScope(), node_kind="module", identity_key="x"))
    assert e.value.code() == grpc.StatusCode.INVALID_ARGUMENT
    with pytest.raises(grpc.RpcError) as e2:  # tenant isolation over the wire
        stub.Impact(ai_pb2.ImpactRequest(scope=common_pb2.TenantScope(tenant_id="t2"), node_kind="module",
                                         identity_key="acme/shop:app/Models"))
    assert e2.value.code() == grpc.StatusCode.NOT_FOUND
