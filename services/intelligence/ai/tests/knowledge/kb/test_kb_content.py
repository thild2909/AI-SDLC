from __future__ import annotations

from typing import Any

import pytest

from msn_ai.knowledge.kb.content import (
    CONTENT_MODELS,
    ContentError,
    TestCaseContent,
    content_dict,
    render_body,
    validate_content,
)
from msn_ai.knowledge.kb.domains import ItemType
from msn_ai.knowledge.kb.policy_models import TechStackContent

MINIMAL: dict[ItemType, dict[str, Any]] = {
    ItemType.BUSINESS_MODEL: {"summary": "Subscription SaaS for clinics"},
    ItemType.BUSINESS_PROCESS: {"summary": "Order to cash", "steps": [{"name": "Place order", "actor": "customer"}]},
    ItemType.BUSINESS_RULE: {"statement": "Refunds are allowed within 30 days"},
    ItemType.PRODUCT_VISION: {"vision": "Every clinic books online"},
    ItemType.PRD: {"summary": "Online booking", "requirements": [{"id": "FR-1", "text": "Patients book a slot"}]},
    ItemType.UX_FLOW: {"summary": "Booking flow", "steps": [{"screen": "Calendar", "action": "pick slot"}]},
    ItemType.WIREFRAME: {"summary": "Calendar screen"},
    ItemType.DESIGN_SYSTEM: {"summary": "Clinic UI kit", "tokens": {"color": {"primary": "#0050b3"}}},
    ItemType.CODING_STANDARD: {"summary": "TypeScript standard", "rules": [{"rule": "no any"}]},
    ItemType.TECH_STACK: {"entries": [{"name": "PostgreSQL", "category": "database", "status": "approved"}]},
    ItemType.LICENSE_POLICY: {"forbidden": ["AGPL-3.0"]},
    ItemType.TECHNICAL_DECISION: {"decision": "Use pgvector for embeddings"},
    ItemType.ARCHITECTURE_CONSTRAINT: {"statement": "No MongoDB", "forbid": ["mongodb"]},
    ItemType.SYSTEM_DESIGN: {"summary": "Modular monolith", "components": [{"name": "booking"}]},
    ItemType.API_DESIGN: {"summary": "Booking API", "endpoints": [{"method": "POST", "path": "/bookings"}]},
    ItemType.ERD: {"summary": "Booking ERD", "entities": [{"name": "Booking"}]},
    ItemType.DATA_DICTIONARY: {"summary": "Booking fields", "fields": [{"name": "slot_start", "type": "timestamptz"}]},
    ItemType.TEST_PLAN: {"summary": "Booking test plan", "levels": ["unit", "e2e"]},
    ItemType.TEST_CASE: {"title": "Book a free slot"},
    ItemType.SECURITY_POLICY: {"summary": "Password policy", "rules": [{"statement": "MFA for admins"}]},
    ItemType.COMPLIANCE_CONTROL: {"statement": "Access reviews quarterly", "framework": "SOC2"},
    ItemType.RUNBOOK: {"summary": "Restart booking worker", "steps": [{"action": "scale to 0", "command": "kubectl"}]},
    ItemType.OPERATIONAL_NOTE: {"summary": "Slot cache stale after DST change"},
    ItemType.PROJECT_CONSTRAINT: {"statement": "Go-live before June", "kind": "timeline"},
    ItemType.DOCUMENT: {"text": "free text"},
}


def test_every_item_type_has_a_content_model_and_renders() -> None:
    assert set(CONTENT_MODELS) == set(ItemType)
    assert set(MINIMAL) == set(ItemType)
    for t, raw in MINIMAL.items():
        m = validate_content(t, raw)
        assert isinstance(m, CONTENT_MODELS[t])
        body = render_body(t, raw, title="T")
        assert body.startswith("T (") and len(body) > 5, t


def test_policy_types_reuse_the_shared_policy_models() -> None:
    assert CONTENT_MODELS[ItemType.TECH_STACK] is TechStackContent
    with pytest.raises(ContentError):  # strict: unknown fields rejected
        validate_content(ItemType.TECH_STACK, {"entries": [], "bogus": 1})


@pytest.mark.parametrize("t", [ItemType.BUSINESS_RULE, ItemType.PRD, ItemType.TEST_CASE, ItemType.ERD])
def test_meaning_field_is_required(t: ItemType) -> None:
    with pytest.raises(ContentError) as ei:
        validate_content(t, {})
    assert ei.value.item_type == t.value and ei.value.errors


def test_camel_case_input_and_extra_fields_are_kept() -> None:
    m = validate_content(ItemType.TEST_CASE, {"title": "Login", "acRefs": ["AC-1"], "automationStatus": "automated",
                                              "linkedRequirementIds": ["FR-1"], "owner": "qa-team"})
    assert isinstance(m, TestCaseContent)
    d = content_dict(m)
    assert d["ac_refs"] == ["AC-1"] and d["automation_status"] == "automated" and d["owner"] == "qa-team"
    with pytest.raises(ContentError):
        validate_content(ItemType.TEST_CASE, {"title": "x", "automationStatus": "sometimes"})


def test_test_case_rendering() -> None:
    body = render_body(ItemType.TEST_CASE, {
        "id": "TC-001", "title": "Book a slot", "acRefs": ["AC-1"], "preconditions": ["logged in"],
        "steps": [{"action": "open calendar", "expected": "free slots shown"}, {"action": "pick 10:00"}],
        "expected": "booking confirmed", "priority": "high", "automationStatus": "planned",
        "linkedRequirementIds": ["FR-1"]})
    for s in ("TC-001: Book a slot", "Priority high", "Requirements: FR-1", "Acceptance criteria: AC-1",
              "1. open calendar", "expect: free slots shown", "2. pick 10:00", "Expected: booking confirmed"):
        assert s in body


def test_erd_rendering_has_entities_attributes_and_relations() -> None:
    body = render_body(ItemType.ERD, {
        "summary": "Booking", "entities": [
            {"name": "Patient", "attributes": [{"name": "id", "type": "uuid", "primaryKey": True}]},
            {"name": "Booking", "attributes": [{"name": "patient_id", "type": "uuid",
                                                "foreignKey": "Patient.id"}]}],
        "relations": [{"fromEntity": "Patient", "toEntity": "Booking", "cardinality": "1:N", "label": "books"}]})
    assert "Entity Patient" in body and "Patient.id: uuid (PK)" in body
    assert "FK → Patient.id" in body and "Relation Patient 1:N Booking (books)" in body


def test_unknown_item_type() -> None:
    with pytest.raises(ContentError):
        validate_content("nope", {})
