from pydantic import BaseModel

from msn.common.v1 import common_pb2 as pb
from msn_ai.core import FakeLLM, LLMRequest, Message, RiskTier, at_least, structured
from msn_ai.core.vocabulary import RISK_FROM_PB, RISK_TO_PB


class Answer(BaseModel):
    tier: RiskTier
    reasons: list[str]


def test_enum_mapping_roundtrip() -> None:
    assert RISK_TO_PB[RiskTier.T2] == pb.RISK_TIER_T2
    assert RISK_FROM_PB[pb.RISK_TIER_T4] is RiskTier.T4
    assert at_least(RiskTier.T3, RiskTier.T2) and not at_least(RiskTier.T1, RiskTier.T2)


def test_structured_output_reasks_once_on_invalid_json() -> None:
    replies = iter(['{"tier": "T9"}', '{"tier": "T2", "reasons": ["touches auth"]}'])
    llm = FakeLLM(handler=lambda req: next(replies))
    out = structured(llm, LLMRequest(messages=[Message("user", "classify")]), Answer)
    assert out.tier is RiskTier.T2 and len(llm.calls) == 2
