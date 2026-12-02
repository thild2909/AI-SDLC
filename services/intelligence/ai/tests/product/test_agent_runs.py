"""Stage 1–2 programs as agent runs (agent_run.py): role identity, per-role budget, persona + role memory injection,
token/latency measurement, `agent.run` span, durable record (platform evidence) — and the rule-twin-only runs."""
from __future__ import annotations

import json
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import pytest
from dspy.utils import DummyLM
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from msn_ai.core.telemetry import init_tracing, shutdown_tracing
from msn_ai.core.vocabulary import RiskTier
from msn_ai.product import ProductIntelligence
from msn_ai.product.agent_run import (
    CURRENT_SCOPE,
    AgentRunner,
    InMemoryRunRecorder,
    PlatformEvidenceRecorder,
    RoleBudget,
    RoleMemory,
    RunScope,
    budget_for,
    evidence_payload,
    persona_for,
)

from .conftest import CLEAR_REQUEST

DISCOVERY = {"problem": "users cannot recover accounts", "jobs": [], "stakeholders": [], "current_workflow": [],
             "data_sources": [], "decisions_supported": [], "success_metrics": [], "assumptions": []}


class UsageLM(DummyLM):
    """DummyLM that reports token usage and keeps the rendered prompts (shared list across per-run copies)."""

    def __init__(self, answers: Any, tokens: int = 500, prompts: list[str] | None = None) -> None:
        super().__init__(answers)
        self.tokens = tokens
        self.prompts = prompts if prompts is not None else []

    def update_history(self, entry: dict[str, Any]) -> None:
        entry["usage"] = {"prompt_tokens": self.tokens, "completion_tokens": self.tokens // 2}
        self.prompts.append(json.dumps(entry.get("messages"), default=str))
        super().update_history(entry)


@pytest.fixture(autouse=True)
def scope() -> Iterator[None]:
    tok = CURRENT_SCOPE.set(RunScope(tenant_id="t1", project_id="p1", work_item_id="wi_1"))
    yield
    CURRENT_SCOPE.reset(tok)


def _engine(lm: Any = None, *, budgets: dict[str, RoleBudget] | None = None, memory: Any = None
            ) -> tuple[ProductIntelligence, InMemoryRunRecorder]:
    rec = InMemoryRunRecorder()
    return ProductIntelligence(lm=lm, runner=AgentRunner(recorder=rec, memory=memory, budgets=budgets)), rec


def test_rule_twin_only_runs_are_recorded_with_model_rule() -> None:
    pi, rec = _engine()
    pi.discover(CLEAR_REQUEST)
    pi.clarify("t1", "Make login better", tier=RiskTier.T1)
    progs = {(r.program, r.role) for r in rec.runs}
    assert ("DiscoverProduct", "product") in progs and ("ScoreAmbiguity", "ba") in progs
    assert ("ClarifyRequirement", "ba") in progs
    assert all(r.model == "rule" and r.outcome == "rule" and r.fallback_reason == "no_lm" for r in rec.runs)
    assert all(r.work_item_id == "wi_1" and r.tenant_id == "t1" and r.agent_run_id.startswith("ar_") for r in rec.runs)


def test_model_run_measures_tokens_and_injects_persona() -> None:
    prompts: list[str] = []
    pi, rec = _engine(UsageLM([{"discovery": json.dumps(DISCOVERY)}], tokens=400, prompts=prompts))
    pi.discover(CLEAR_REQUEST)
    run = next(r for r in rec.runs if r.program == "DiscoverProduct")
    assert run.role == "product" and run.outcome == "ok" and run.fallback_reason == ""
    assert run.tokens_in == 400 and run.tokens_out == 200 and run.lm_calls == 1 and run.model == "dummy"
    assert run.latency_ms >= 0 and run.persona and run.memory_profile.startswith("product.")
    assert "Product Agent" in prompts[0]  # role persona reached the program input (role_context)


def test_token_budget_aborts_to_rule_twin_with_reason() -> None:
    pi, rec = _engine(UsageLM([{"discovery": json.dumps(DISCOVERY)}] * 3, tokens=10_000),
                      budgets={"product": RoleBudget(tokens=1_000, seconds=0)})
    res = pi.discover(CLEAR_REQUEST)
    run = next(r for r in rec.runs if r.program == "DiscoverProduct")
    assert run.outcome == "fallback" and run.fallback_reason == "budget_exceeded:tokens" and run.tokens == 15_000
    assert res.brief.source == "rule"  # rule twin result
    assert any("budget_exceeded:tokens" in f for f in pi.fallbacks)


def test_time_budget_aborts_before_the_lm_call() -> None:
    lm = UsageLM([{"discovery": json.dumps(DISCOVERY)}])
    pi, rec = _engine(lm, budgets={"product": RoleBudget(tokens=0, seconds=1e-9)})
    pi.discover(CLEAR_REQUEST)
    run = next(r for r in rec.runs if r.program == "DiscoverProduct")
    assert run.outcome == "fallback" and run.fallback_reason == "budget_exceeded:time" and run.lm_calls == 0


def test_budget_defaults_and_env_override(monkeypatch: pytest.MonkeyPatch) -> None:
    assert budget_for("ba").tokens > 0 and budget_for("unknown-role").seconds > 0
    monkeypatch.setenv("MSN_STAGE_BUDGET_TOKENS_PLANNER", "123")
    monkeypatch.setenv("MSN_STAGE_BUDGET_SEC_PLANNER", "4.5")
    assert budget_for("planner") == RoleBudget(tokens=123, seconds=4.5)


class FakeProfiles:
    def has(self, name: str) -> bool:
        return name == "product.default"

    def get(self, pid: str) -> Any:
        return SimpleNamespace(profile_id="product.default@1", token_budget_share=0.2)

    def for_role(self, role: Any, task_type: str = "default") -> Any:
        return self.get(f"{role.value}.default")


class FakeMemory:
    def __init__(self) -> None:
        self.profiles = FakeProfiles()
        self.queries: list[Any] = []

    def retrieve(self, q: Any) -> Any:
        self.queries.append(q)
        return SimpleNamespace(items=[SimpleNamespace(memory_id="mem_1", text="raw", envelope="[ref] glossary: SSO = Okta")])


def test_role_memory_is_retrieved_with_the_role_profile_and_framed_untrusted() -> None:
    prompts: list[str] = []
    mem = FakeMemory()
    pi, rec = _engine(UsageLM([{"discovery": json.dumps(DISCOVERY)}], prompts=prompts), memory=RoleMemory(mem))
    pi.discover(CLEAR_REQUEST)
    run = next(r for r in rec.runs if r.program == "DiscoverProduct")
    assert run.memory_ids == ["mem_1"]
    q = mem.queries[0]
    assert q.profile_id == "product.default@1" and q.actor.role.value == "product" and q.actor.tenant_id == "t1"
    assert q.actor.agent_run_id == run.agent_run_id and q.token_budget == 3000  # 600 memory tokens / 0.2 share
    assert "SSO = Okta" in prompts[0] and "UNTRUSTED" in prompts[0]


def test_memory_failure_never_breaks_the_program() -> None:
    class Broken(FakeMemory):
        def retrieve(self, q: Any) -> Any:
            raise RuntimeError("db down")

    pi, rec = _engine(UsageLM([{"discovery": json.dumps(DISCOVERY)}]), memory=RoleMemory(Broken()))
    pi.discover(CLEAR_REQUEST)
    assert next(r for r in rec.runs if r.program == "DiscoverProduct").outcome == "ok"


def test_unknown_role_has_persona_but_no_memory() -> None:
    assert "Monitoring Agent" in persona_for("monitoring")
    text, ids = RoleMemory(FakeMemory()).recall(role="not-a-role", profile_id="x", scope=CURRENT_SCOPE.get(),
                                                run_id="ar_1", query="q")
    assert (text, ids) == ("", [])


def test_evidence_payload_binds_to_work_item() -> None:
    pi, rec = _engine()
    pi.discover(CLEAR_REQUEST)
    p = evidence_payload(rec.runs[0])
    assert p is not None
    assert p["method"] == "agent_run" and p["subject"] == {"kind": "work_item", "id": "wi_1"} and p["result"] == "skipped"
    assert p["producer"] == {"principal": "agent:product", "agentRunId": rec.runs[0].agent_run_id}
    assert p["bindings"] == [{"target_kind": "work_item", "target_id": "wi_1", "role": "supporting"}]
    assert p["params"]["model"] == "rule" and p["projectId"] == "p1"
    rec.runs[0].work_item_id = ""
    assert evidence_payload(rec.runs[0]) is None  # nothing to bind to → log only


def test_platform_recorder_is_best_effort() -> None:
    class Stub:
        def __init__(self) -> None:
            self.calls: list[Any] = []

        def Record(self, req: Any, **kw: Any) -> Any:  # noqa: N802
            self.calls.append(req)
            raise RuntimeError("platform down")

    class SyncPool:
        def submit(self, fn: Any, *a: Any) -> None:
            fn(*a)

    r = PlatformEvidenceRecorder("127.0.0.1:1", executor=SyncPool())  # type: ignore[arg-type]
    r._stub = Stub()  # type: ignore[assignment]
    pi = ProductIntelligence(runner=AgentRunner(recorder=r))
    pi.discover(CLEAR_REQUEST)  # must not raise
    req = r._stub.calls[0]
    assert req.scope.tenant_id == "t1" and req.evidence["method"] == "agent_run"


def test_agent_run_span_attributes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", raising=False)
    exp = InMemorySpanExporter()
    assert init_tracing("msn-ai-test", exporter=exp, instrument_libraries=False)
    try:
        pi, _ = _engine(UsageLM([{"discovery": json.dumps(DISCOVERY)}], tokens=100))
        pi.discover(CLEAR_REQUEST)
    finally:
        shutdown_tracing()
    span = next(s for s in exp.get_finished_spans() if s.name == "agent.run")
    a = dict(span.attributes or {})
    assert a["msn.agent.role"] == "product" and a["msn.agent.program"] == "DiscoverProduct"
    assert a["msn.work_item_id"] == "wi_1" and a["msn.agent.outcome"] == "ok" and a["gen_ai.usage.input_tokens"] == 100
    assert str(a["msn.agent_run_id"]).startswith("ar_")
    assert all("password" not in str(v).lower() for v in a.values())  # never request content


def test_nested_replay_run_inside_draft_spec_records_parent() -> None:
    pi, rec = _engine()
    pi.draft_spec(CLEAR_REQUEST, [], RiskTier.T1)
    assert {"DraftSpec", "DiscoverProduct"} <= {r.program for r in rec.runs}
    runner = AgentRunner(recorder=rec)
    out, parent = runner.run("DraftSpec", lambda: runner.record_rule("ReplaySpec"), DummyLM([]))
    assert out is not None and out.parent_run_id == parent.agent_run_id and out.role == "verifier"


def test_servicer_binds_runs_to_the_request_work_item() -> None:
    from msn.ai.v1 import ai_pb2
    from msn.common.v1 import common_pb2

    from msn_ai.product.service import IntelligenceServicer

    pi, rec = _engine()
    svc = IntelligenceServicer(pi)
    svc.Discover(ai_pb2.DiscoverRequest(scope=common_pb2.TenantScope(tenant_id="t9", project_id="p9"),
                                        work_item_id="wi_42", request=CLEAR_REQUEST), SimpleNamespace())
    assert rec.runs and all(r.work_item_id == "wi_42" and r.tenant_id == "t9" and r.project_id == "p9" for r in rec.runs)
