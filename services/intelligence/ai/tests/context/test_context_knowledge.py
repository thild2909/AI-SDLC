"""Context Engine × SDLC knowledge (docs/modules/knowledge.md): the `knowledge` template source, role × domain least
privilege, approval filter, reference framing and KB tagging of every manifest item."""
from __future__ import annotations

import itertools
from typing import Any

from msn_ai.context import AssembleInput, ContextEngine, HeuristicEstimator
from msn_ai.context.manifest import build_manifest
from msn_ai.context.templates import ContextTemplate, ResolvedTemplate, validate_template
from msn_ai.context.types import KnowledgeSnippet
from msn_ai.core.vocabulary import AgentRole, Trust
from msn_ai.knowledge.kb.domains import default_readable
from msn_ai.memory import ManualClock, MemoryActor, sequential_ids

_nonce = itertools.count(1)


class FakeKnowledge:
    """Returns one snippet per requested domain (+ one leaking snippet when `leak`), records calls."""

    def __init__(self, *, leak: str | None = None, status: str = "approved") -> None:
        self.calls: list[dict[str, Any]] = []
        self.leak = leak
        self.status = status

    def readable_domains(self, *, tenant_id: str, role: AgentRole) -> list[str]:
        return sorted(d.value for d in default_readable(role.value))

    def search(self, *, actor: MemoryActor, role: AgentRole, domains: list[str], query: str,
               token_budget: int) -> list[KnowledgeSnippet]:
        self.calls.append({"role": role, "domains": list(domains), "query": query})
        out = [KnowledgeSnippet(ref=f"ki://{d}-1@v2", text=f"{d} fact for {query[:20]}", sdlc_domain=d, kb="project",
                                title=f"{d} item", version="v2", score=0.8, trust=Trust.APPROVED, status=self.status)
               for d in domains]
        if self.leak:
            out.append(KnowledgeSnippet(ref="ki://leak@v1", text="secret business model", sdlc_domain=self.leak,
                                        kb="project", score=0.9, trust=Trust.APPROVED, status="approved"))
        return out


def template(role: str = "backend", **knowledge: Any) -> ContextTemplate:
    doc = {"template_id": f"{role}.default", "version": 1, "agent_role": role, "task_type": "default",
           "title": "t", "profile": "standard", "token_budget": 16000, "reserve_share": 0.2, "system_share": 0.1,
           "sources": [{"source": "requirement", "priority": 100, "budget_share": 0.15, "required": True,
                        "compression": "none"},
                       {"source": "knowledge", "priority": 80, "budget_share": 0.3, **knowledge}]}
    t, errors = validate_template(doc)
    assert t is not None, errors
    return t


def inp(t: ContextTemplate | None, role: str = "backend") -> AssembleInput:
    return AssembleInput.model_validate({
        "actor": MemoryActor(tenant_id="t1", project_id="p1", principal=f"agent:{role}", role=AgentRole(role)),
        "task_contract_ref": "T-1@h", "agent_role": role, "context_profile": "standard", "token_budget": 16000,
        "adapter_instruction_delivery": "per_turn",
        "task": {"task_id": "T-1", "goal": "Create customer API",
                 "acceptance": [{"ac_id": "AC1", "statement": "POST /customers creates a customer"}]},
        "policy": [{"ref": "policy://p", "text": "Platform policy."}], "template": t})


def engine(k: FakeKnowledge) -> ContextEngine:
    return ContextEngine(knowledge=k, estimator=HeuristicEstimator(), nonce=lambda: f"n{next(_nonce):08d}",
                         clock=ManualClock("2026-01-01T00:00:00Z"), ids=sequential_ids())


def items(pkg: Any, slot: str = "knowledge") -> list[Any]:
    return [i for s in pkg.slots if s.slot == slot for i in s.items]


def test_role_only_receives_readable_domains_as_reference() -> None:
    k = FakeKnowledge()
    pkg = engine(k).assemble(inp(template("backend")))
    assert set(k.calls[0]["domains"]) == {d.value for d in default_readable("backend")}
    assert "business" not in k.calls[0]["domains"]  # backend may not read business knowledge
    got = items(pkg)
    assert got and all(i.framing == "reference" for i in got)  # knowledge is never delivered as instructions
    assert {i.sdlc_domain for i in got} <= {d.value for d in default_readable("backend")}
    assert all(i.kb == "project" for i in got)


def test_template_domains_are_intersected_with_role_access() -> None:
    k = FakeKnowledge()
    engine(k).assemble(inp(template("frontend", knowledge_domains=["design", "business"]), role="frontend"))
    assert k.calls[0]["domains"] == ["design"]  # business requested by the template but not readable by frontend


def test_no_readable_domain_records_access_denied_without_calling_provider() -> None:
    k = FakeKnowledge()
    pkg = engine(k).assemble(inp(template("backend", knowledge_domains=["business"])))
    assert k.calls == []
    assert [d.reason for d in pkg.dropped if d.source == "knowledge"] == ["access_denied"]


def test_provider_leak_is_dropped_defence_in_depth() -> None:
    pkg = engine(FakeKnowledge(leak="business")).assemble(inp(template("backend")))
    assert "ki://leak@v1" not in {i.source_ref for i in items(pkg)}
    assert any(d.ref == "ki://leak@v1" and d.reason == "access_denied" for d in pkg.dropped)


def test_unapproved_items_are_excluded_unless_template_allows() -> None:
    pkg = engine(FakeKnowledge(status="proposed")).assemble(inp(template("backend")))
    assert items(pkg) == []
    assert {d.reason for d in pkg.dropped if d.source == "knowledge"} == {"unapproved"}
    pkg = engine(FakeKnowledge(status="proposed")).assemble(inp(template("backend", include_unapproved=True)))
    assert items(pkg)


def test_without_template_knowledge_is_not_injected_by_default_profiles() -> None:
    k = FakeKnowledge()
    pkg = engine(k).assemble(inp(None))
    assert k.calls == [] and items(pkg) == []


def test_manifest_tags_every_item_with_kb_and_domain() -> None:
    t = template("backend")
    pkg = engine(FakeKnowledge()).assemble(inp(t))
    m = build_manifest(pkg, manifest_id="m1", tenant_id="t1", project_id="p1", task_id="T-1", run_id=None,
                       kind="preview", task_type="default", resolved=ResolvedTemplate(template=t, source="default"),
                       created_by="test")
    by_slot = {i.slot: i for i in m.items}
    assert by_slot["policy"].kb == "harness"
    assert by_slot["task"].kb == "project" and by_slot["task"].sdlc_domain == "requirement"
    assert by_slot["knowledge"].kb == "project" and by_slot["knowledge"].sdlc_domain is not None


def test_knowledge_options_only_on_knowledge_source() -> None:
    doc = {"template_id": "qa.default", "version": 1, "agent_role": "qa", "task_type": "default", "title": "t",
           "token_budget": 16000, "reserve_share": 0.2, "system_share": 0.1,
           "sources": [{"source": "requirement", "priority": 100, "budget_share": 0.15, "required": True,
                        "compression": "none"},
                       {"source": "code", "priority": 90, "budget_share": 0.2, "knowledge_domains": ["testing"]}]}
    t, errors = validate_template(doc)
    assert t is None and any("knowledge_domains" in e for e in errors)
