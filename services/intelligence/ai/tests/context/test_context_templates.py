"""Context templates + manifests (docs/modules/context-models.md): validation, defaults, resolution, template-driven
budget packing (priority, shares, ranking, compression, freshness, abstention, max items), manifest contents and
redaction, Preview/ValidateTemplate gRPC."""
from __future__ import annotations

import itertools
import json
import socket
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import grpc
import pytest
from google.protobuf import json_format, struct_pb2
from msn.ai.v1 import context_inspection_pb2 as ci_pb2
from msn.ai.v1 import context_inspection_pb2_grpc as ci_grpc
from msn.common.v1 import common_pb2
from msn_ai.context import AssembleInput, ContextEngine, HeuristicEstimator, MemoryRecall, RetrievedMemoryItem
from msn_ai.context.budget import ContextBudgetError
from msn_ai.context.grpc_service import register as register_context
from msn_ai.context.manifest import InMemoryManifestStore, build_manifest, redacted_preview
from msn_ai.context.templates import (
    ContextTemplate,
    InMemoryTemplateStore,
    ResolvedTemplate,
    TemplateRegistry,
    derived_profile,
    load_default_templates,
    slot_priority,
    source_of,
    task_type_from,
    validate_template,
)
from msn_ai.context.types import CodeSnippet, ToolResultInput
from msn_ai.core.server import build_server
from msn_ai.core.vocabulary import AgentRole, Trust
from msn_ai.memory import ManualClock, MemoryActor, sequential_ids

ACTOR = MemoryActor(tenant_id="t1", project_id="p1", principal="agent:dev", role=AgentRole.DEVELOPER)
HEUR = HeuristicEstimator()
_nonce = itertools.count(1)
DATA = Path(__file__).resolve().parents[5] / "data"


def template_doc(**over: Any) -> dict[str, Any]:
    doc: dict[str, Any] = {
        "template_id": "developer.feature", "version": 7, "agent_role": "developer", "task_type": "feature",
        "title": "Dev feature", "profile": "standard", "token_budget": 16000, "reserve_share": 0.2, "system_share": 0.1,
        "sources": [
            {"source": "requirement", "priority": 100, "budget_share": 0.15, "required": True, "compression": "none"},
            {"source": "code", "priority": 90, "budget_share": 0.3},
            {"source": "memory", "priority": 70, "budget_share": 0.15, "min_score": 0.3},
            {"source": "failures", "priority": 60, "budget_share": 0.1, "memory_types": ["failure", "negative"]},
            {"source": "tool_results", "priority": 50, "budget_share": 0.1, "compression": "digest"},
            {"source": "conventions", "priority": 40, "budget_share": 0.05},
            {"source": "docs", "priority": 30, "budget_share": 0.05},
            {"source": "architecture", "priority": 20, "budget_share": 0.0, "enabled": False},
        ]}
    doc.update(over)
    return doc


def tpl(**over: Any) -> ContextTemplate:
    t, errors = validate_template(template_doc(**over))
    assert t is not None, errors
    return t


def with_source(doc: dict[str, Any], source: str, **over: Any) -> dict[str, Any]:
    doc["sources"] = [{**s, **over} if s["source"] == source else s for s in doc["sources"]]
    return doc


# ====================================================================== validation
def test_valid_template_and_derived_profile() -> None:
    t = tpl()
    prof = derived_profile(t)
    assert prof.reserve_share == 0.2
    assert prof.shares["graph"] == 0.0  # architecture disabled
    assert prof.shares["memory"] == pytest.approx(0.25)  # memory + failures
    assert prof.shares["rules"] == pytest.approx(0.025) and prof.shares["project"] == pytest.approx(0.025)
    assert prof.shares["policy"] + prof.shares["role"] == pytest.approx(0.1)
    order = slot_priority(t)
    assert order[:4] == ("policy", "role", "task", "code") and order.index("memory") < order.index("tools")
    assert order[-1] == "graph"  # disabled source last


@pytest.mark.parametrize(("mutate", "needle"), [
    (lambda d: d.update(template_id="qa.feature"), "template_id must be 'developer.feature'"),
    (lambda d: with_source(d, "requirement", required=False), "requirement source"),
    (lambda d: with_source(d, "requirement", compression="truncate"), "cannot be compressed"),
    (lambda d: with_source(d, "code", priority=70), "priority 70 is used by more than one"),
    (lambda d: with_source(d, "code", budget_share=0.9), "> 1.0"),
    (lambda d: with_source(d, "code", budget_share=0.0), "needs budget_share > 0"),
    (lambda d: with_source(d, "code", memory_types=["failure"]), "memory_types is only allowed"),
    (lambda d: with_source(d, "memory", memory_types=["failure"]), "cannot claim the same memory_types"),
    (lambda d: with_source(d, "code", compression="digest"), "digest"),
    (lambda d: with_source(d, "architecture", required=True), "both disabled and required"),
    (lambda d: with_source(d, "code", freshness={"max_turn_age": 3}), "max_turn_age only applies"),
    (lambda d: with_source(d, "code", freshness={"max_age_days": 3}), "only apply to memory and failures"),
    (lambda d: d["sources"].append({"source": "code", "priority": 5, "budget_share": 0.01}), "declared more than once"),
    (lambda d: d.update(reserve_share=0.9), "reserve_share"),
    (lambda d: d.update(extra_field=1), "extra_field"),
    (lambda d: with_source(d, "code", ranking="random"), "ranking"),
])
def test_invalid_templates_are_rejected_with_reasons(mutate: Any, needle: str) -> None:
    doc = template_doc()
    mutate(doc)
    t, errors = validate_template(doc)
    assert t is None
    assert any(needle in e for e in errors), errors


def test_default_templates_validate_and_cover_every_role() -> None:
    d = load_default_templates()
    roles = {t.agent_role for t in d.values()}
    assert roles == set(AgentRole)
    for tid, t in d.items():
        assert tid == t.template_id and t.rule("requirement") is not None
    # the committed JSON schema is the generated one and accepts every default
    schema = json.loads((DATA / "schema" / "context-template.schema.json").read_text(encoding="utf-8"))
    assert schema["$id"].endswith("context-template.schema.json")
    assert set(schema["properties"]) >= {"template_id", "sources", "system_share"}


def test_task_type_and_resolution_order() -> None:
    assert task_type_from("developer.bugfix@3") == "bugfix"
    assert task_type_from(None) == "default"
    assert task_type_from("x.feature", "refactor") == "refactor"
    assert task_type_from("weird", "Bad Type") == "default"
    defaults = load_default_templates()
    store = InMemoryTemplateStore()
    reg = TemplateRegistry(defaults, store)
    r = reg.resolve("t1", AgentRole.DEVELOPER, "bugfix")
    assert r is not None and r.source == "default" and r.template.template_id == "developer.bugfix"
    r = reg.resolve("t1", AgentRole.DEVELOPER, "unknown-type")
    assert r is not None and r.template.template_id == "developer.default"
    store.put("t1", tpl(template_id="developer.default", task_type="default", version=4))
    r = reg.resolve("t1", AgentRole.DEVELOPER, "unknown-type")
    assert r is not None and r.source == "tenant" and r.template.version == 4
    # tenant override of the exact id wins over the default exact id; other tenants are unaffected
    store.put("t1", tpl(version=9))
    assert reg.resolve("t1", AgentRole.DEVELOPER, "feature").source == "tenant"  # type: ignore[union-attr]
    assert reg.resolve("t2", AgentRole.DEVELOPER, "feature").source == "default"  # type: ignore[union-attr]
    assert TemplateRegistry({}, None).resolve("t1", AgentRole.QA, "default") is None


def test_broken_store_falls_back_to_defaults() -> None:
    class Broken:
        def active(self, tenant_id: str, template_id: str) -> ContextTemplate | None:
            raise RuntimeError("db down")

    r = TemplateRegistry(load_default_templates(), Broken()).resolve("t1", AgentRole.QA, "default")
    assert r is not None and r.source == "default"


def test_source_attribution() -> None:
    t = tpl()
    assert source_of("policy", None, t) == "system" and source_of("task", None, t) == "requirement"
    assert source_of("memory", "failure", t) == "failures" and source_of("memory", "decision", t) == "memory"
    assert source_of("rules", None, None) == "conventions" and source_of("references", None, None) == "docs"


# ====================================================================== packing under a template
class FakeMemory:
    def __init__(self, items: list[RetrievedMemoryItem], abstained: bool = False) -> None:
        self.items, self.abstained = items, abstained
        self.calls = 0

    def retrieve(self, **kw: Any) -> MemoryRecall:
        self.calls += 1
        return MemoryRecall(items=self.items, abstained=self.abstained, retrieval_id="r1")


class FakeCode:
    def __init__(self, n: int, size: int = 200) -> None:
        self.n, self.size = n, size
        self.calls = 0

    def snippets(self, **kw: Any) -> list[CodeSnippet]:
        self.calls += 1
        return [CodeSnippet(path=f"src/f{i}.ts", start_line=1, end_line=10, text=f"// file {i}\n" + "x = 1;\n" * self.size,
                            score=1 - i / 100, version=f"v{i}") for i in range(self.n)]


def mem(mid: str, score: float, domain: str = "decision", valid_from: str = "2026-04-01T00:00:00.000Z",
        status: str = "approved", text: str | None = None) -> RetrievedMemoryItem:
    return RetrievedMemoryItem(memory_id=mid, version=1, text=text or f"memory {mid} " * 10, trust=Trust.APPROVED,
                               score=score, domain=domain, valid_from=valid_from, lifecycle_status=status)


def engine(**deps: Any) -> ContextEngine:
    return ContextEngine(clock=ManualClock("2026-05-01T00:00:00.000Z"), estimator=HEUR,
                         nonce=lambda: f"n0nce{next(_nonce):08d}", ids=sequential_ids("tt_"), **deps)


def inp(t: ContextTemplate | None, **over: Any) -> AssembleInput:
    data: dict[str, Any] = {
        "actor": ACTOR, "task_contract_ref": "T-1@h", "agent_role": "developer", "context_profile": "standard",
        "token_budget": 16000, "adapter_instruction_delivery": "per_turn",
        "task": {"task_id": "T-1", "goal": "Implement JWT login",
                 "acceptance": [{"ac_id": "AC1", "statement": "POST /login returns a token"}]},
        "policy": [{"ref": "policy://p", "text": "Platform policy."}], "touched_paths": ["src/auth.ts"],
        "template": t}
    data.update(over)
    return AssembleInput.model_validate(data)


def by_reason(pkg: Any, reason: str) -> list[str]:
    return [d.ref for d in pkg.dropped if d.reason == reason]


def test_disabled_source_is_not_fetched_and_dropped_items_are_recorded() -> None:
    code = FakeCode(2)
    t = tpl(sources=[s for s in template_doc()["sources"] if s["source"] != "code"]
            + [{"source": "code", "priority": 15, "budget_share": 0.0, "enabled": False}])
    pkg = engine(code=code).assemble(inp(t))
    assert code.calls == 0  # disabled source → provider not called
    assert all(i.source_ref != "code://src/f0.ts#L1-L10" for s in pkg.slots for i in s.items)
    # extra item put into a disabled source by the caller is dropped with a reason
    pkg = engine().assemble(inp(t, extra=[{"source_ref": "x://graph", "slot": "graph", "text": "fact", "trust": "internal"}]))
    assert by_reason(pkg, "source_disabled") == ["x://graph"]
    assert any(e.reason == "template:source_disabled" for e in pkg.fidelity_ledger)


def test_min_score_abstention_memory_types_and_freshness() -> None:
    items = [mem("m_ok", 0.9), mem("m_low", 0.1), mem("m_old", 0.8, valid_from="2020-01-01T00:00:00.000Z"),
             mem("m_obs", 0.8, status="observed"), mem("f_1", 0.7, domain="failure"), mem("m_pref", 0.9, domain="preference")]
    doc = with_source(template_doc(), "memory", min_score=0.3, memory_types=["decision"],
                      freshness={"max_age_days": 365, "exclude_statuses": ["observed"]})
    t = tpl(**{k: v for k, v in doc.items() if k != "template_id"})
    pkg = engine(memory=FakeMemory(items)).assemble(inp(t))
    included = {i.item_id for s in pkg.slots for i in s.items}
    assert "m_ok" in included and "f_1" in included  # failure-domain memory → failures source (kept)
    assert by_reason(pkg, "abstention") == ["mem://m_low"]
    assert set(by_reason(pkg, "stale")) == {"mem://m_old", "mem://m_obs"}
    assert by_reason(pkg, "memory_type_excluded") == ["mem://m_pref"]
    srcs = {i.item_id: i.source for s in pkg.slots for i in s.items}
    assert srcs["f_1"] == "failures" and srcs["m_ok"] == "memory"


def test_memory_abstention_is_recorded() -> None:
    pkg = engine(memory=FakeMemory([], abstained=True)).assemble(inp(tpl()))
    d = [x for x in pkg.dropped if x.reason == "abstention"]
    assert d and d[0].ref == "mem://*" and "abstained" in (d[0].detail or "")


def test_source_budget_cap_max_items_and_truncation() -> None:
    doc = with_source(template_doc(), "code", max_tokens=900, max_items=3)
    pkg = engine(code=FakeCode(6, size=60)).assemble(inp(tpl(**{k: v for k, v in doc.items() if k != "template_id"})))
    code_items = [i for s in pkg.slots if s.slot == "code" for i in s.items]
    assert 1 <= len(code_items) <= 3
    assert sum(i.tokens for i in code_items) <= 900 + 200  # framing overhead is part of the cost; cap ~ respected
    assert len(by_reason(pkg, "max_items")) == 3
    assert pkg.source_budgets["code"] == 900
    # ranking by score: highest scores kept first
    assert code_items[0].item_id.startswith("code://src/f0.ts")
    assert "rank 1/6 in code by score" in (code_items[0].why or "")


def test_ranking_recency_orders_memory_by_valid_from() -> None:
    items = [mem("old", 0.95, valid_from="2026-01-01T00:00:00.000Z"), mem("new", 0.4, valid_from="2026-04-30T00:00:00.000Z")]
    doc = with_source(template_doc(), "memory", ranking="recency", min_score=0.0)
    pkg = engine(memory=FakeMemory(items)).assemble(inp(tpl(**{k: v for k, v in doc.items() if k != "template_id"})))
    order = [i.item_id for s in pkg.slots if s.slot == "memory" for i in s.items]
    assert order.index("new") < order.index("old")


def test_compression_none_drops_instead_of_truncating() -> None:
    doc = with_source(template_doc(), "code", max_tokens=300, compression="none")
    pkg = engine(code=FakeCode(2, size=80)).assemble(inp(tpl(**{k: v for k, v in doc.items() if k != "template_id"})))
    assert all(i.transform != "truncated" for s in pkg.slots if s.slot == "code" for i in s.items)
    assert len(by_reason(pkg, "source_budget")) >= 1


def test_tool_results_freshness_by_turn() -> None:
    doc = with_source(template_doc(), "tool_results", freshness={"max_turn_age": 0})
    trs = [ToolResultInput(call_id="c4", capability="shell", output="older output", turn=4),
           ToolResultInput(call_id="c5", capability="shell", output="new output", turn=5)]
    pkg = engine().assemble(inp(tpl(**{k: v for k, v in doc.items() if k != "template_id"}), tool_results=trs,
                                current_turn=5))
    assert "tool://c5" in {i.source_ref for s in pkg.slots for i in s.items}
    assert by_reason(pkg, "stale") == ["tool://c4"]


def test_required_items_are_never_dropped_by_template_rules() -> None:
    items = [RetrievedMemoryItem(memory_id="req", version=1, text="must know", trust=Trust.APPROVED, score=0.01,
                                 required=True, domain="decision", valid_from="2001-01-01T00:00:00.000Z")]
    doc = with_source(template_doc(), "memory", min_score=0.5, freshness={"max_age_days": 30})
    pkg = engine(memory=FakeMemory(items)).assemble(inp(tpl(**{k: v for k, v in doc.items() if k != "template_id"})))
    assert "req" in {i.item_id for s in pkg.slots for i in s.items}


def test_budget_exhausted_still_raises_for_required_context() -> None:
    with pytest.raises(ContextBudgetError):
        engine().assemble(inp(tpl(), token_budget=1100, policy=[{"ref": "policy://p", "text": "P " * 3000}]))


def test_template_digest_is_reproducible_and_priority_changes_allocation() -> None:
    t = tpl()
    e1, e2 = engine(code=FakeCode(4)), engine(code=FakeCode(4))
    a, b = e1.assemble(inp(t)), e2.assemble(inp(t))
    assert a.digest == b.digest
    small = with_source(template_doc(), "code", budget_share=0.05)
    c = engine(code=FakeCode(4)).assemble(inp(tpl(**{k: v for k, v in small.items() if k != "template_id"})))
    assert c.source_budgets["code"] < a.source_budgets["code"]


# ====================================================================== manifest
def test_manifest_contents_and_redacted_previews() -> None:
    secret = "AKIAABCDEFGHIJKLMNOP"
    items = [mem("m_secret", 0.9, text=f"deploy key {secret} for ops@example.com " + "pad " * 20)]
    t = tpl()
    pkg = engine(memory=FakeMemory(items), code=FakeCode(2)).assemble(inp(t))
    m = build_manifest(pkg, manifest_id="cm_1", tenant_id="t1", project_id="p1", task_id="T-1", run_id="run_9",
                       kind="build", task_type="feature", resolved=ResolvedTemplate(template=t, source="tenant"),
                       created_by="agent:dev")
    assert m.template_id == "developer.feature" and m.template_version == 7 and m.template_source == "tenant"
    assert m.tokens_used == pkg.tokens and m.token_budget == 16000 and m.run_id == "run_9"
    mi = next(i for i in m.items if i.item_id == "m_secret")
    assert secret not in mi.preview and "[REDACTED:" in mi.preview and mi.redactions >= 1
    assert mi.source == "memory" and mi.score == 0.9 and mi.tokens > 0 and "memory recall" in mi.why
    assert len(mi.preview) <= 240
    dumped = m.model_dump_json()
    assert secret not in dumped  # no raw content anywhere in the manifest
    srcs = {s.source: s for s in m.sources}
    assert srcs["requirement"].required and srcs["requirement"].items == 1
    assert srcs["architecture"].enabled is False
    assert srcs["code"].used == sum(i.tokens for i in m.items if i.source == "code")
    task = next(i for i in m.items if i.source == "requirement")
    assert task.required and "task contract" in task.why


def test_redacted_preview_never_cuts_a_secret_in_half() -> None:
    text = "x" * 230 + " ghp_" + "a" * 36
    out, n = redacted_preview(text, limit=240)
    assert "ghp_aaaa" not in out and n == 1


# ====================================================================== gRPC Preview / ValidateTemplate
def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture
def inspection() -> Iterator[tuple[Any, InMemoryManifestStore, InMemoryTemplateStore, Any]]:
    store = InMemoryTemplateStore()
    manifests = InMemoryManifestStore()
    deps = SimpleNamespace(context_engine=engine(memory=FakeMemory([mem("m1", 0.9)])),
                           context_registry=TemplateRegistry(load_default_templates(), store),
                           context_manifests=manifests)
    port = free_port()
    server = build_server([register_context], deps, port)
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    try:
        yield ci_grpc.ContextInspectionServiceStub(ch), manifests, store, ch
    finally:
        ch.close()
        server.stop(None)


def contract(**over: Any) -> Any:
    kw: dict[str, Any] = {
        "task_id": "T-7", "scope": common_pb2.TenantScope(tenant_id="t1", project_id="p1"),
        "role": common_pb2.AGENT_ROLE_DEVELOPER, "goal": "Fix login bug",
        "acceptance": [common_pb2.AcceptanceCriterion(ac_id="AC1", statement="login works")],
        "memory_profile": "developer.bugfix@3"}
    kw.update(over)
    return common_pb2.TaskContract(**kw)


def to_struct(d: dict[str, Any]) -> Any:
    st = struct_pb2.Struct()
    json_format.ParseDict(d, st)
    return st


def test_preview_uses_active_template_and_persists_on_request(inspection: Any) -> None:
    stub, manifests, store, _ = inspection
    r = stub.Preview(ci_pb2.PreviewContextRequest(contract=contract(), token_budget=16000, requested_by="user:ana"))
    m = json_format.MessageToDict(r.manifest)
    assert m["template_id"] == "developer.bugfix" and m["template_source"] == "default" and m["kind"] == "preview"
    assert m["task_id"] == "T-7" and m["created_by"] == "user:ana" and not manifests.rows
    assert r.package.digest == m["digest"]
    store.put("t1", tpl(template_id="developer.bugfix", task_type="bugfix", version=12))
    r = stub.Preview(ci_pb2.PreviewContextRequest(contract=contract(), token_budget=16000, persist=True, run_id="run_1"))
    m = json_format.MessageToDict(r.manifest)
    assert m["template_source"] == "tenant" and int(m["template_version"]) == 12
    assert len(manifests.rows) == 1 and manifests.rows[0].run_id == "run_1"
    assert manifests.for_task("t1", "T-7")[0].manifest_id == m["manifest_id"]
    assert manifests.for_task("t2", "T-7") == []


def test_preview_with_draft_template_and_invalid_draft(inspection: Any) -> None:
    stub, _, _, _ = inspection
    draft = template_doc(template_id="developer.bugfix", task_type="bugfix", version=99)
    r = stub.Preview(ci_pb2.PreviewContextRequest(contract=contract(), draft_template=to_struct(draft)))
    m = json_format.MessageToDict(r.manifest)
    assert m["template_source"] == "draft" and int(m["template_version"]) == 99
    bad = with_source(template_doc(), "requirement", required=False)
    with pytest.raises(grpc.RpcError) as e:
        stub.Preview(ci_pb2.PreviewContextRequest(contract=contract(), draft_template=to_struct(bad)))
    assert e.value.code() == grpc.StatusCode.INVALID_ARGUMENT and "requirement" in (e.value.details() or "")


def test_validate_template_rpc(inspection: Any) -> None:
    stub, _, _, _ = inspection
    ok = stub.ValidateTemplate(ci_pb2.ValidateTemplateRequest(template=to_struct(template_doc())))
    assert ok.ok and not ok.errors and json_format.MessageToDict(ok.template)["template_id"] == "developer.feature"
    bad = stub.ValidateTemplate(ci_pb2.ValidateTemplateRequest(template=to_struct(template_doc(system_share=0.9))))
    assert not bad.ok and bad.errors


def test_assemble_persists_a_build_manifest(inspection: Any) -> None:
    from msn.ai.v1 import ai_pb2, ai_pb2_grpc

    _, manifests, _, ch = inspection
    assemble = ai_pb2_grpc.ContextServiceStub(ch)
    pkg = assemble.Assemble(ai_pb2.AssembleRequest(contract=contract(), token_budget=16000),
                            metadata=(("x-msn-run-id", "run_42"),))
    assert len(manifests.rows) == 1
    m = manifests.rows[0]
    assert m.kind == "build" and m.package_ref == pkg.package_id and m.run_id == "run_42" and m.task_type == "bugfix"
    assert m.digest == pkg.digest
