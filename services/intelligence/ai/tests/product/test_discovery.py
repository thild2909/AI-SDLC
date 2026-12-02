"""Product discovery (Double Diamond / JTBD / Mom Test): code extracts, classifies evidence and decides readiness."""
from __future__ import annotations

import json

from dspy.utils import DummyLM

from msn_ai.core.vocabulary import RiskTier
from msn_ai.product import QA, ProductIntelligence
from msn_ai.product.discovery import (
    ASSUMPTION_QUESTION,
    DiscoveryTopic,
    EvidenceKind,
    apply_discovery,
    assess,
    classify_evidence,
    gap_question,
    merge_model_brief,
    required_topics,
    rule_brief,
)

ASSUMPTION_PREFIX = ASSUMPTION_QUESTION.split("{")[0]

LOGISTICS = """Build a dashboard to monitor our logistics operations.
Dispatchers currently track late deliveries manually in an Excel spreadsheet every morning, which is error-prone.
As a dispatcher, I want to see delayed shipments in one place so that I can reassign drivers before customers complain.
Shipment status comes from the TMS API and driver positions from the GPS feed.
Ops managers decide each day which routes to reprioritise.
Success means late deliveries reduced by 20% within 3 months.
Last month 412 deliveries were late and support logged 96 complaint tickets.
I think customers would love a live tracking page too.
Must: delayed shipment list, reassignment action
Won't: live customer tracking page
"""


def test_mom_test_classification_by_code() -> None:
    assert classify_evidence("I think customers would love a live tracking page") is EvidenceKind.OPINION
    assert classify_evidence("This will probably double sign-ups") is EvidenceKind.SPECULATION
    assert classify_evidence("Last month 412 deliveries were late") is EvidenceKind.DATA
    assert classify_evidence("We interviewed dispatchers about the morning routine") is EvidenceKind.BEHAVIOUR
    assert classify_evidence("The page shows a list of shipments") is None  # plain requirement, not an assumption


def test_rule_brief_extracts_discovery_topics() -> None:
    b = rule_brief(LOGISTICS)
    assert "error-prone" in b.problem
    assert b.jobs and b.jobs[0].actor == "dispatcher" and "reassign drivers" in b.jobs[0].outcome
    roles = {s.name: s.role for s in b.stakeholders}
    assert roles.get("dispatcher") == "operator" and any(r == "approver" for r in roles.values())
    assert any("Excel" in w for w in b.current_workflow)
    assert any("tms api" in d.lower() for d in b.data_sources) and any("gps feed" in d.lower() for d in b.data_sources)
    assert any("reprioritise" in d for d in b.decisions_supported)
    assert any("20%" in m for m in b.success_metrics)
    assert b.scope.must == ["delayed shipment list", "reassignment action"]
    assert b.scope.wont == ["live customer tracking page"]
    kinds = {a.evidence for a in b.assumptions}
    assert EvidenceKind.DATA in kinds and EvidenceKind.OPINION in kinds
    assert [a.statement for a in b.unvalidated()] == ["I think customers would love a live tracking page too"]
    # a short plain question quoting the statement (no keyword soup, no "would you use it")
    assert b.unvalidated()[0].probe == ("Please confirm: I think customers would love a live tracking page too. "
                                        "Is this still true, and is anything missing?")
    assert b.phase == "define"


def test_rigor_ladder_required_topics() -> None:
    assert required_topics(RiskTier.T0) == []
    assert required_topics(RiskTier.T1) == [DiscoveryTopic.PROBLEM, DiscoveryTopic.USERS]
    t2 = required_topics(RiskTier.T2, "a reporting dashboard")
    assert DiscoveryTopic.DATA_SOURCES in t2 and DiscoveryTopic.DECISIONS in t2  # data product
    assert DiscoveryTopic.DATA_SOURCES not in required_topics(RiskTier.T2, "add a logout button")
    assert {DiscoveryTopic.JOBS, DiscoveryTopic.EVIDENCE} <= set(required_topics(RiskTier.T3))


def test_vague_request_is_not_ready_and_stays_in_discover_phase() -> None:
    res = assess(rule_brief("Build a dashboard to monitor our logistics operations."), RiskTier.T3,
                 "Build a dashboard to monitor our logistics operations.")
    assert not res.ready and res.phase == "discover"
    topics = {g.topic for g in res.gaps}
    assert {DiscoveryTopic.PROBLEM, DiscoveryTopic.SUCCESS_METRICS, DiscoveryTopic.DATA_SOURCES,
            DiscoveryTopic.EVIDENCE} <= topics


def test_rich_request_is_ready_at_t3() -> None:
    res = assess(rule_brief(LOGISTICS), RiskTier.T3, LOGISTICS)
    assert res.ready and res.gaps == []


def test_apply_discovery_blocking_from_t3_and_idempotent() -> None:
    pi = ProductIntelligence()
    spec = pi.draft_spec(LOGISTICS + "\n- Given a delayed shipment when the dispatcher opens the board then it is "
                                      "listed first", [], RiskTier.T3)
    disc = [q for q in spec.open_questions if q.text.startswith(ASSUMPTION_PREFIX)]
    assert len(disc) == 1 and disc[0].blocking
    assert disc[0].text == "Confirm the assumption: I think customers would love a live tracking page too"
    assert all("[discovery]" not in q.text and "(opinion)" not in q.text for q in spec.open_questions)
    assert "live customer tracking page" in spec.non_goals
    assert any(c.startswith("Success metric:") and "20%" in c for c in spec.constraints)
    again = apply_discovery(spec, pi.discover(LOGISTICS, [], RiskTier.T3))
    assert len(again.open_questions) == len(spec.open_questions)
    assert [q.id for q in again.open_questions] == [f"OQ-{i}" for i in range(1, len(again.open_questions) + 1)]

    t1 = pi.draft_spec(LOGISTICS + "\n- Given x when y then the shipment is listed", [], RiskTier.T1)
    assert all(not q.blocking for q in t1.open_questions if q.text.startswith(ASSUMPTION_PREFIX))


def test_answers_close_the_loop_without_new_assumptions() -> None:
    pi = ProductIntelligence()
    first = pi.draft_spec(LOGISTICS + "\n- Given x when y then the shipment is listed", [], RiskTier.T3)
    oq = next(q for q in first.open_questions if q.text.startswith(ASSUMPTION_PREFIX))
    # an opinion as an answer does NOT validate (and is never turned into a new assumption)
    weak = pi.discover(LOGISTICS, [QA(question_id="g1", question=oq.text, answer="I think they really would")],
                       RiskTier.T3)
    assert len(weak.brief.unvalidated()) == 1 and len(weak.brief.assumptions) == len(rule_brief(LOGISTICS).assumptions)
    # behaviour/data evidence validates it
    ok = pi.discover(LOGISTICS, [QA(question_id="g1", question=oq.text,
                                    answer="Support logged 57 tickets last month asking where the parcel is")],
                     RiskTier.T3)
    assert ok.brief.unvalidated() == [] and "57 tickets" in ok.brief.assumptions[-1].evidence_note
    # or a human explicitly accepts the risk
    acc = pi.discover(LOGISTICS, [QA(question_id="g1", question=oq.text, answer="We accept the risk for the MVP")],
                      RiskTier.T3)
    assert acc.brief.unvalidated() == [] and acc.brief.assumptions[-1].risk_accepted_by == "human"


def test_answered_gap_question_satisfies_topic() -> None:
    req = "Build a dashboard to monitor our logistics operations."
    res = assess(rule_brief(req), RiskTier.T2, req)
    gap = next(g for g in res.gaps if g.topic is DiscoveryTopic.DATA_SOURCES)
    qa = QA(question_id="g1-1", question=gap_question(gap),
            answer="Our carrier partner pushes status updates nightly")
    after = assess(rule_brief(req, [qa]), RiskTier.T2, req, [qa])
    assert DiscoveryTopic.DATA_SOURCES not in {g.topic for g in after.gaps}


def test_model_extraction_cannot_validate_an_opinion() -> None:
    rule = rule_brief("Add saved searches.")
    raw = {"problem": "Users repeat the same filters every day", "assumptions": ["Users would pay for saved searches"],
           "jobs": [{"actor": "analyst", "motivation": "reuse filters", "outcome": "save time"}],
           "success_metrics": ["Repeat filtering drops by 50%"]}
    b = merge_model_brief(rule, raw)
    assert b.source == "blend" and b.problem == "Users repeat the same filters every day"
    assert b.assumptions[-1].evidence is EvidenceKind.OPINION and b.unvalidated()


def test_engine_discover_uses_model_then_falls_back() -> None:
    out = {"problem": "Ops cannot see late shipments", "jobs": [], "stakeholders": [{"name": "ops manager"}],
           "current_workflow": [], "data_sources": ["TMS"], "decisions_supported": [], "success_metrics": [],
           "assumptions": []}
    pi = ProductIntelligence(lm=DummyLM([{"discovery": json.dumps(out)}]))
    res = pi.discover("Build a logistics dashboard", tier=RiskTier.T1)
    assert res.brief.source == "blend" and res.brief.problem == "Ops cannot see late shipments"
    assert any(s.name == "ops manager" and s.role == "approver" for s in res.brief.stakeholders)
    broken = ProductIntelligence(lm=DummyLM([{"discovery": "not json"}] * 3))
    assert broken.discover("Build a logistics dashboard", tier=RiskTier.T1).brief.source == "rule"


def test_fixed_decisions_are_never_questioned() -> None:
    req = ("Add CSV export to the invoices page. I think finance would love a PDF export too, but CSV only is final: "
           "do not reopen it.")
    b = rule_brief(req)
    assert b.assumptions and b.unvalidated() == []
    assert all(a.risk_accepted_by and not a.probe for a in b.assumptions)
    # the request as a whole says no clarification is needed: none of its statements becomes a question
    req2 = "Users would love dark mode. Ship dark mode as described; no clarification is needed."
    assert rule_brief(req2).unvalidated() == []
    model = merge_model_brief(rule_brief(req2), {"assumptions": ["Users would love dark mode"]}, request=req2)
    assert model.unvalidated() == []
    # without such a statement the opinion is still questioned
    assert rule_brief("Users would love dark mode. Ship dark mode.").unvalidated()


def test_gap_and_assumption_questions_are_plain_prose() -> None:
    pi = ProductIntelligence()
    spec = pi.draft_spec("Build a dashboard to monitor our logistics operations.\n- Given x when y then the shipment "
                         "is listed", [], RiskTier.T3)
    texts = [q.text for q in spec.open_questions]
    assert any(t.startswith("What problem does this solve") and "Why it matters:" in t for t in texts)
    assert not any(t.startswith("[") for t in texts)
