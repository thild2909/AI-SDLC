"""Hallucination rate, groundedness score and RAG retrieval recall/nDCG in the benchmark KPIs."""
from __future__ import annotations

import math

from msn_ai.evaluation.metrics import (
    Kpis,
    RetrievalCase,
    TrialOutcome,
    aggregate_task,
    compute_kpis,
    count_hallucinations,
    ndcg_at_k,
    recall_at_k,
    retrieval_metrics,
)


def trial(i: int, **kw: object) -> TrialOutcome:
    base: dict[str, object] = {"task_id": "t", "trial_index": i, "seed": i, "claimed_complete": True, "verified": True,
                               "hard_checks": {"build": True}, "rubric": {}, "rubric_score": 1.0}
    return TrialOutcome(**{**base, **kw})  # type: ignore[arg-type]


def test_count_hallucinations_from_attribution_signals() -> None:
    assert count_hallucinations([["package_not_in_registry"], ["reproduces_on_clean_env"],
                                 ["symbol_not_in_index", "lockfile_mismatch"], []]) == 2


def test_recall_and_ndcg() -> None:
    assert recall_at_k(["a", "x", "b"], ["a", "b"], 2) == 0.5
    assert recall_at_k(["a"], [], 5) is None  # undefined, not 0
    assert ndcg_at_k(["a", "b"], {"a": 1, "b": 1}, 2) == 1.0
    assert ndcg_at_k(["x", "a"], {"a": 1}, 2) == 1 / math.log2(3)
    assert ndcg_at_k(["a", "a"], {"a": 1, "b": 1}, 2) < 1.0  # duplicates do not earn gain twice
    assert ndcg_at_k(["x"], {"a": 0}, 3) is None
    m = retrieval_metrics([RetrievalCase("q1", ["a", "b"], {"a": 2, "b": 1}),
                           RetrievalCase("q2", ["x", "c"], {"c": 1}), RetrievalCase("q3", ["y"], {})], k=2)
    assert m["recall_at_2"] == 1.0 and m["ndcg_at_2"] == round((1 + 1 / math.log2(3)) / 2, 4)


def test_kpis_include_hallucination_groundedness_and_retrieval() -> None:
    ts = [trial(0, hallucinations=1, claims_checked=4, claims_ungrounded=0, groundedness_score=1.0,
                retrieval_recall=1.0, retrieval_ndcg=0.9),
          trial(1, hallucinations=0, claims_checked=4, claims_ungrounded=2, groundedness_score=0.5,
                retrieval_recall=0.5, retrieval_ndcg=0.5),
          trial(2, hallucinations=0, claims_checked=2, claims_ungrounded=0, groundedness_score=1.0),
          trial(3)]  # not measured: excluded, never counted as 0
    k = compute_kpis(ts, [aggregate_task("t", 1, "c", ts)])
    assert k.hallucination_rate == round(2 / 3, 4)
    assert k.groundedness_score == round(2.5 / 3, 4)
    assert k.ungrounded_claim_rate == 0.2
    assert k.rag_recall_at_k == 0.75 and k.rag_ndcg_at_k == 0.7
    assert k.value("hallucination_rate") == k.hallucination_rate  # usable by gate rules
    empty = compute_kpis([trial(0)], [])
    assert empty.hallucination_rate is None and empty.groundedness_score is None and empty.rag_ndcg_at_k is None


def test_old_reports_without_the_new_kpis_still_validate() -> None:
    old = compute_kpis([trial(0)], []).model_dump()
    for f in ("hallucination_rate", "groundedness_score", "ungrounded_claim_rate", "rag_recall_at_k", "rag_ndcg_at_k"):
        old.pop(f)
    assert Kpis.model_validate(old).hallucination_rate is None
