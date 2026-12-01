"""Groundedness / claim verification (rule twin + closed-question model judge with self-consistency), the
LlmClosedQuestionJudge self-consistency vote, and POST /v1/verify/groundedness."""
from __future__ import annotations

import itertools
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient

from msn_ai.core.llm import FakeLLM, LLMRequest
from msn_ai.core.settings import Settings
from msn_ai.http_api import create_app
from msn_ai.verification.groundedness import (
    Claim,
    Evidence,
    GroundednessVerifier,
    aggregate_claim_answers,
    extract_claims,
    rule_verdict,
)
from msn_ai.verification.judge import CLOSED_QUESTIONS, LlmClosedQuestionJudge, majority_vote

EV = [Evidence("E1", "TokenService.verify checks the JWT signature with the HS256 secret. Expired tokens are rejected."),
      Evidence("E2", "Orders are paginated with a cursor; the page size is 50.")]
TEXT = """# Summary
The verifier found that `TokenService.verify` checks the JWT signature [E1].
- Orders are paginated with a cursor and the page size is 100 [E2].
- The refreshToken flow rotates signing keys every hour [E9].
Expired tokens are not rejected by the service.
Is the cache warm?
```
const x = notAClaim()
```
"""


def test_extract_claims_parses_citations_and_skips_non_claims() -> None:
    cs = extract_claims(TEXT)
    assert [c.citations for c in cs] == [("E1",), ("E2",), ("E9",), ()]
    assert cs[0].text == "The verifier found that `TokenService.verify` checks the JWT signature."
    assert not any("cache" in c.text or "notAClaim" in c.text for c in cs)  # questions / code fences skipped
    assert extract_claims("See [the docs](http://x) for more details about tokens.")[0].citations == ()


def test_rule_twin_verdicts_and_score() -> None:
    rep = GroundednessVerifier().verify(EV, TEXT)
    v = {c.claim_id: c for c in rep.claims}
    assert v["c1"].verdict == "supported" and v["c1"].best_evidence_id == "E1" and v["c1"].decided_by == "rule"
    assert v["c2"].verdict == "unsupported" and "number_not_in_evidence:100" in v["c2"].reasons
    assert v["c3"].invalid_citations == ("E9",) and "unknown_citation:E9" in v["c3"].reasons
    assert "unknown_symbol:refreshToken" in v["c3"].reasons and v["c3"].hard_failure
    assert "negation_mismatch" in v["c4"].reasons
    assert rep.grounded_score == 0.25 and rep.grounded is False and len(rep.ungrounded) == 3
    d = rep.to_dict()
    assert d["counts"] == {"supported": 1, "unsupported": 3, "contradicted": 0} and d["mode"] == "rule"


def test_required_citations_and_empty_input() -> None:
    c = Claim("c1", "Expired tokens are rejected by the service")
    assert rule_verdict(c, {e.id: e for e in EV}).verdict == "supported"
    req = rule_verdict(c, {e.id: e for e in EV}, require_citations=True)
    assert req.verdict == "unsupported" and "missing_citation" in req.reasons
    empty = GroundednessVerifier().verify(EV, "")
    assert empty.grounded_score is None and empty.grounded is True and empty.claims == ()
    assert GroundednessVerifier().verify({"a": "tokens are rejected when expired"},
                                         claims=[Claim("x", "expired tokens are rejected")]).grounded


def _judge_llm(answers: dict[str, Any] | Any) -> FakeLLM:
    it = iter(answers) if isinstance(answers, list) else None

    def handler(req: LLMRequest) -> Any:
        return next(it) if it is not None else answers
    return FakeLLM(handler=handler)


def test_model_judge_decides_soft_claims_but_never_overrides_hard_rule_failures() -> None:
    llm = _judge_llm({"entailed": "yes", "contradicted": "no"})
    rep = GroundednessVerifier(mode="model", llm=llm).verify(EV, TEXT, tenant_id="t1")
    v = {c.claim_id: c for c in rep.claims}
    assert v["c1"].decided_by == "model" and v["c1"].verdict == "supported"
    assert v["c4"].decided_by == "model" and v["c4"].verdict == "supported"  # soft (negation) → model decides
    assert v["c2"].decided_by == "rule" and v["c2"].verdict == "unsupported"  # number absent: hard
    assert v["c3"].decided_by == "rule" and v["c3"].verdict == "unsupported"  # unknown citation: hard
    assert rep.model_calls == 2 and len(llm.calls) == 2 and all(c.tenant_id == "t1" for c in llm.calls)
    assert "UNTRUSTED DATA" in llm.calls[0].messages[0].content and "<untrusted_claim>" in llm.calls[0].messages[1].content
    contra = GroundednessVerifier(mode="model", llm=_judge_llm({"entailed": "no", "contradicted": "yes"}))
    r2 = contra.verify(EV, claims=[Claim("c", "TokenService.verify checks the JWT signature", ("E1",))])
    assert r2.claims[0].verdict == "contradicted" and r2.grounded is False


def test_model_abstain_and_failure_fall_back_to_the_rule_verdict() -> None:
    claim = [Claim("c", "TokenService.verify checks the JWT signature", ("E1",))]
    abstain = GroundednessVerifier(mode="model", llm=_judge_llm({"entailed": "unknown"})).verify(EV, claims=claim)
    assert abstain.claims[0].decided_by == "rule" and abstain.claims[0].verdict == "supported"
    broken = GroundednessVerifier(mode="model", llm=FakeLLM(default="garbage")).verify(EV, claims=claim)
    assert broken.claims[0].decided_by == "rule-fallback" and broken.claims[0].verdict == "supported"


def test_self_consistency_majority_and_abstain_on_disagreement() -> None:
    assert aggregate_claim_answers({"entailed": "yes"}) == "supported"
    assert aggregate_claim_answers({"entailed": "unknown"}) is None
    yes, no = {"entailed": "yes", "contradicted": "no"}, {"entailed": "no", "contradicted": "no"}
    claim = [Claim("c", "TokenService.verify checks the JWT signature", ("E1",))]
    llm = _judge_llm([yes, yes, no])
    r = GroundednessVerifier(mode="model", llm=llm, samples=3).verify(EV, claims=claim)
    assert r.claims[0].verdict == "supported" and r.model_calls == 3
    assert all(c.temperature > 0 for c in llm.calls)  # k > 1 samples are drawn with temperature
    split = GroundednessVerifier(mode="model", llm=_judge_llm([yes, no]), samples=2).verify(EV, claims=claim)
    assert split.claims[0].decided_by == "rule"  # 1–1 ⇒ unknown ⇒ abstain ⇒ rule twin


def test_majority_vote_counts_failed_samples_as_abstentions() -> None:
    assert majority_vote([{"q": "yes"}, {"q": "yes"}, {"q": "no"}], ["q"]) == {"q": "yes"}
    assert majority_vote([{"q": "yes"}, {"q": "no"}], ["q"]) == {"q": "unknown"}
    assert majority_vote([{"q": "yes"}], ["q"], k=3) == {"q": "unknown"}  # 2 of 3 samples failed


def test_closed_question_judge_self_consistency() -> None:
    qs = list(CLOSED_QUESTIONS)
    one = FakeLLM(default={"infra_error": "yes"})
    assert LlmClosedQuestionJudge(one, samples=1).answer(qs, "ECONNRESET")["infra_error"] == "yes"
    assert len(one.calls) == 1 and one.calls[0].temperature == 0.0  # default k = 1: unchanged cost/behaviour
    cyc = itertools.cycle([{"infra_error": "yes", "data_state": "yes"}, {"infra_error": "yes", "data_state": "no"},
                           {"infra_error": "yes"}])
    three = FakeLLM(handler=lambda _r: next(cyc))
    a = LlmClosedQuestionJudge(three, samples=3).answer(qs, "ECONNRESET")
    assert a["infra_error"] == "yes" and a["data_state"] == "unknown" and len(three.calls) == 3
    with pytest.raises(ValueError):
        LlmClosedQuestionJudge(FakeLLM(default="nope"), samples=2).answer(qs, "x")  # every sample failed


def test_verifier_from_settings() -> None:
    assert GroundednessVerifier.from_settings(Settings(llm_mode="fake", groundedness_mode="model")).mode == "rule"
    v = GroundednessVerifier.from_settings(Settings(groundedness_mode="model", judge_self_consistency_k=3), llm=FakeLLM())
    assert v.mode == "model" and v.samples == 3


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.setenv("MSN_ENV", "test")
    monkeypatch.setenv("MSN_AUTH_DEV_TOKENS", "tok-m=t1:u1:member,tok-v=t1:u2:viewer")
    import msn_ai.core.settings as settings_mod
    monkeypatch.setattr(settings_mod, "get_settings", lambda: Settings(llm_mode="fake"))  # no gateway in tests
    return TestClient(create_app(SimpleNamespace(memory_manager=None)))


def test_http_groundedness_endpoint(client: TestClient) -> None:
    body = {"text": TEXT, "evidence": [{"id": e.id, "text": e.text} for e in EV]}
    assert client.post("/v1/verify/groundedness", json=body).status_code == 401
    assert client.post("/v1/verify/groundedness", json=body, headers={"Authorization": "Bearer tok-v"}).status_code == 403
    r = client.post("/v1/verify/groundedness", json=body, headers={"Authorization": "Bearer tok-m"})
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["groundedScore"] == 0.25 and d["grounded"] is False and len(d["claims"]) == 4
    claims = {"claims": [{"text": "Expired tokens are rejected", "citations": ["E1"]}], "requireCitations": True,
              "evidence": body["evidence"], "mode": "model"}  # model requested in fake mode → rule twin
    r2 = client.post("/v1/verify/groundedness", json=claims, headers={"Authorization": "Bearer tok-m"}).json()
    assert r2["grounded"] is True and r2["claims"][0]["claimId"] == "c1"
    bad = {"evidence": [{"id": "a", "text": "x"}, {"id": "a", "text": "y"}], "text": "tokens are rejected always"}
    assert client.post("/v1/verify/groundedness", json=bad, headers={"Authorization": "Bearer tok-m"}).status_code == 400
    assert client.post("/v1/verify/groundedness", json={"evidence": []},
                       headers={"Authorization": "Bearer tok-m"}).status_code == 400
