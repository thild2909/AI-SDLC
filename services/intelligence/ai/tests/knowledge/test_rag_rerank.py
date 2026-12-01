"""RAG second stage: lexical (rule twin) + model reranker, relevance threshold, evidence-sufficiency signal, embedder
factory, KnowledgeService.search_with_evidence and the gRPC trailing-metadata evidence signal."""
from __future__ import annotations

import re
from typing import Any

import pytest
from msn.ai.v1 import ai_pb2
from msn.common.v1 import common_pb2

from msn_ai.core.llm import FakeLLM, LLMRequest
from msn_ai.core.settings import Settings
from msn_ai.knowledge.codeintel import MemoryFs
from msn_ai.knowledge.graph import KnowledgeGraph
from msn_ai.knowledge.grpc_service import KnowledgeDeps, KnowledgeServicer
from msn_ai.knowledge.memory_store import InMemoryKgStore
from msn_ai.knowledge.rag import (
    CodeSearchIndex,
    HashingEmbedder,
    LexicalReranker,
    LlmReranker,
    MemoryEmbedderAdapter,
    RerankCandidate,
    assess_evidence,
    embedder_from_settings,
    reranker_from_settings,
)
from msn_ai.knowledge.service import KnowledgeService

CANDS = [
    RerankCandidate("orders", "export function listOrders(cursor) { /* pagination cursor */ }", 0.033, "listOrders",
                    "src/orders.ts"),
    RerankCandidate("jwt", "export function verifyToken(t: string) { return jwt.verify(t, SECRET) }", 0.030,
                    "verifyToken", "src/auth/jwt.ts"),
    RerankCandidate("bucket", "class TokenBucket { take() {} } // rate limiter", 0.031, "TokenBucket", "src/rate.ts"),
]

FILES = {
    "src/auth/jwt.ts": "import jwt from 'jsonwebtoken';\nexport function verifyToken(token: string): boolean {\n"
                       "  return Boolean(jwt.verify(token, process.env.SECRET!));\n}\n",
    "src/orders.ts": "export function listOrders(cursor: string, limit = 50) {\n  return db.page(cursor, limit);\n}\n",
    "README.md": "# Orders\nOrders are paginated with a cursor.\n## Auth\nJWT tokens are verified by verifyToken.\n",
}


def test_lexical_reranker_is_deterministic_and_promotes_the_relevant_passage() -> None:
    r = LexicalReranker()
    a = r.rerank("verify jwt token", CANDS)
    assert a == r.rerank("verify jwt token", list(reversed(CANDS)))  # order-independent
    assert a[0].id == "jwt" and a[0].decided_by == "rule" and 0 < a[0].relevance <= 1
    assert a[0].relevance > a[1].relevance
    assert r.rerank("verifyToken", CANDS)[0].id == "jwt"  # symbol-name match
    assert all(x.relevance == 0.0 for x in r.rerank("", CANDS))


def test_assess_evidence_flags_missing_symbols_low_coverage_and_threshold() -> None:
    ok = assess_evidence("verify jwt token", [CANDS[1].text], 0.8, threshold=0.2, min_coverage=0.5)
    assert ok.sufficient and ok.reason == "ok" and ok.term_coverage == 1.0
    sym = assess_evidence("where is deleteInvoice called", [CANDS[1].text], 0.5, threshold=0.2, min_coverage=0.1)
    assert not sym.sufficient and sym.reason == "missing_symbols" and sym.missing_symbols == ("deleteInvoice",)
    low = assess_evidence("kubernetes helm chart ingress", [CANDS[1].text], 0.5, threshold=0.2, min_coverage=0.5)
    assert not low.sufficient and low.reason == "low_coverage"
    below = assess_evidence("verify", [], 0.05, threshold=0.2, min_coverage=0.5)
    assert not below.sufficient and below.reason == "below_threshold"
    none = assess_evidence("verify", [], None, threshold=0.2, min_coverage=0.5)
    assert none.reason == "no_hits" and none.to_dict()["insufficient_evidence"] is True


def _grading_llm(relevant: str) -> FakeLLM:
    def handler(req: LLMRequest) -> Any:
        user = req.messages[1].content
        grades = []
        for pid, body in re.findall(r'<untrusted_passage id="(p\d+)"[^>]*>\n(.*?)\n</untrusted_passage>', user, re.DOTALL):
            grades.append({"id": pid, "relevance": 3 if relevant in body else 0})
        return {"grades": grades}
    return FakeLLM(handler=handler)


def test_model_reranker_grades_in_bounded_batches_and_frames_passages_as_untrusted() -> None:
    llm = _grading_llm("TokenBucket")
    r = LlmReranker(llm, batch_size=2, max_calls=5)
    out = r.rerank("verify jwt token", CANDS, tenant_id="t1")
    assert out[0].id == "bucket" and out[0].decided_by == "model"  # the model's grade wins over lexical
    assert r.last_calls == 2 and len(llm.calls) == 2  # 3 candidates, batches of 2
    assert all(c.tenant_id == "t1" and c.model_tier == "fast" for c in llm.calls)
    assert "UNTRUSTED DATA" in llm.calls[0].messages[0].content


def test_model_reranker_cost_cap_and_failure_fall_back_to_the_rule_twin() -> None:
    llm = _grading_llm("TokenBucket")
    capped = LlmReranker(llm, batch_size=1, max_calls=1, max_candidates=10)
    out = capped.rerank("verify jwt token", CANDS)
    assert capped.last_calls == 1
    assert sum(1 for x in out if x.decided_by == "model") == 1  # only the first batch was graded
    assert sum(1 for x in out if x.decided_by == "rule") == 2
    broken = LlmReranker(FakeLLM(default="not json"), batch_size=10)
    fb = broken.rerank("verify jwt token", CANDS)
    assert [x.id for x in fb] == [x.id for x in LexicalReranker().rerank("verify jwt token", CANDS)]
    assert {x.decided_by for x in fb} == {"rule-fallback"}


def test_reranker_and_embedder_factories() -> None:
    assert reranker_from_settings(Settings(rag_rerank_mode="off")) is None
    assert isinstance(reranker_from_settings(Settings(rag_rerank_mode="rule")), LexicalReranker)
    # model mode in fake LLM mode without an explicit client → rule twin (local stack keeps working)
    assert isinstance(reranker_from_settings(Settings(rag_rerank_mode="model", llm_mode="fake")), LexicalReranker)
    m = reranker_from_settings(Settings(rag_rerank_mode="model", rag_rerank_max_calls=3), llm=FakeLLM())
    assert isinstance(m, LlmReranker) and m.max_calls == 3
    assert isinstance(embedder_from_settings(Settings(llm_mode="fake")), HashingEmbedder)
    gw = embedder_from_settings(Settings(llm_mode="gateway", rag_embedder="gateway"))
    assert isinstance(gw, MemoryEmbedderAdapter) and gw.dim == 256 and gw.model_id.startswith("gateway:")
    with pytest.raises(ValueError):
        embedder_from_settings(Settings(), mode="bogus")


def test_memory_embedder_adapter_batches_into_the_rag_protocol() -> None:
    class Inner:
        dimension, model_id = 8, "fake-8"
        def __init__(self) -> None:
            self.calls: list[int] = []

        def embed(self, texts: list[str]) -> list[list[float]]:
            self.calls.append(len(texts))
            return [[1.0] + [0.0] * 7 for _ in texts]

    inner = Inner()
    a = MemoryEmbedderAdapter(inner, batch=2)
    assert a.dim == 8 and len(a.embed(["a", "b", "c"])) == 3 and inner.calls == [2, 1]
    idx = CodeSearchIndex(a)  # usable as the RAG index embedder
    assert idx.size("t1") == 0


@pytest.fixture
def svc() -> KnowledgeService:
    s = KnowledgeService(KnowledgeGraph(InMemoryKgStore()), CodeSearchIndex(HashingEmbedder(128)),
                         reranker=LexicalReranker(), relevance_threshold=0.2, min_term_coverage=0.5)
    s.index_repository("t1", "acme/app", fs=MemoryFs(FILES))
    return s


def test_search_with_evidence_reranks_thresholds_and_signals_insufficient_evidence(svc: KnowledgeService) -> None:
    res = svc.search_with_evidence("t1", "verify jwt token", k=3)
    assert res.reranker == "rule" and res.evidence.sufficient
    assert res.hits[0].symbol == "verifyToken" and res.hits[0].relevance is not None
    assert all(h.relevance is not None and h.relevance >= 0.2 for h in res.hits)
    assert "relevance" in res.hits[0].to_dict()
    assert [h.chunk_id for h in svc.search("t1", "verify jwt token", 3)] == [h.chunk_id for h in res.hits]
    miss = svc.search_with_evidence("t1", "deleteInvoice stripe webhook", k=3)
    assert miss.insufficient_evidence and miss.evidence.reason in ("below_threshold", "missing_symbols")
    assert miss.to_dict()["evidence"]["insufficient_evidence"] is True
    # tenant isolation: another tenant sees nothing
    other = svc.search_with_evidence("t2", "verify jwt token", k=3)
    assert other.hits == [] and other.evidence.reason == "no_hits"


def test_search_without_reranker_keeps_first_stage_order(svc: KnowledgeService) -> None:
    svc.reranker = None
    res = svc.search_with_evidence("t1", "verify jwt token", k=2)
    assert res.reranker == "off" and res.dropped == 0 and all(h.relevance is None for h in res.hits)


class _Ctx:
    def __init__(self) -> None:
        self.trailing: tuple[tuple[str, str], ...] = ()

    def set_trailing_metadata(self, md: tuple[tuple[str, str], ...]) -> None:
        self.trailing = md

    def abort(self, code: Any, msg: str) -> None:
        raise AssertionError(f"{code}: {msg}")


def test_grpc_search_carries_relevance_and_the_evidence_signal(svc: KnowledgeService) -> None:
    servicer = KnowledgeServicer(KnowledgeDeps(svc))
    ctx = _Ctx()
    out = servicer.Search(ai_pb2.SearchRequest(scope=common_pb2.TenantScope(tenant_id="t1"), query="verify jwt token",
                                               k=3), ctx)
    assert out.hits and "relevance" in out.hits[0].fields
    assert dict(ctx.trailing)["x-msn-evidence"] == "sufficient" and dict(ctx.trailing)["x-msn-reranker"] == "rule"
    servicer.Search(ai_pb2.SearchRequest(scope=common_pb2.TenantScope(tenant_id="t1"),
                                         query="deleteInvoice stripe webhook", k=3), ctx)
    assert dict(ctx.trailing)["x-msn-evidence"] == "insufficient"
