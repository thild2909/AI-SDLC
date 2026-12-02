"""gRPC AttributionService (api/proto/msn/ai/v1/ai.proto). `register(server, deps)` mounts it.

Request mapping
- tenant / task / tier / repair-loop budget / repo from `contract` (TaskContract).
- `error_code`: contracts ErrorCode name, with or without the `ERROR_CODE_` prefix.
- `check_results[]` (Struct): failed checks feed the rule layer — keys `kind|source` (compile, test, tool, gate, …),
  `status` (only non-passed checks are used; `not_run`/`skipped` are never treated as passed nor as failures),
  `exit_code`, `stdout`, `stderr`, `output`, `failing_tests` (ids or {test_id, message}), `commit`, `stop_reason`,
  `token_count`, `max_context_tokens`, `stall_detected`, `policy_verdict`, `policy_decision_id`, `gate`,
  `unmapped_ac_ids`, `contradictory_ac_ids`, `evidence_ids`.
- `history[]` (Struct): test-run history `{test_id, commit, passed, at}` for flaky detection.
Response: class/confidence/root cause/recovery from the attribution; `recovery_kind` and `escalate` come from the
repair-loop decision (`escalate` = the loop must not continue automatically: escalate / ask_human / stop).
"""
from __future__ import annotations

import dataclasses
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Any, NoReturn

import grpc
from google.protobuf import json_format
from msn.ai.v1 import ai_pb2, ai_pb2_grpc

from ..core.llm import default_llm
from ..core.settings import Settings, get_settings
from ..core.vocabulary import DECIDED_TO_PB, RISK_FROM_PB, RiskTier
from .adapters import KnowledgeSymbolIndex, StaticRunHistory
from .engine import EngineDeps, FailureAttributionEngine
from .judge import LlmClosedQuestionJudge
from .repair_loop import NoAttributionError
from .service import FailureAttributionService
from .store import PgAttributionStore
from .types import (
    Command,
    FailingTest,
    FailureInput,
    GateFailure,
    PolicyDecision,
    RunHistoryProvider,
    TestRun,
)

SERVICE_NAME = "msn.ai.v1.AttributionService"
_SOURCES = {"compile", "test", "tool", "gate", "executor", "command", "policy", "budget", "entropy"}
_ALIASES = {"build": "compile", "typecheck": "compile", "lint": "compile", "unit_test": "test",
            "integration_test": "test", "e2e": "test", "api_test": "test"}


def _abort(ctx: grpc.ServicerContext, code: grpc.StatusCode, msg: str) -> NoReturn:
    ctx.abort(code, msg)
    raise AssertionError("unreachable")


class _MergedHistory:
    def __init__(self, parts: Sequence[RunHistoryProvider]) -> None:
        self._parts = parts

    def history(self, tenant_id: str, test_ids: Sequence[str]) -> Sequence[TestRun]:
        out: list[TestRun] = []
        for p in self._parts:
            out.extend(p.history(tenant_id, test_ids))
        return out


def failure_input_from_request(req: ai_pb2.AttributionRequest) -> tuple[FailureInput, RiskTier, int | None,
                                                                          list[TestRun]]:
    c = req.contract
    tenant = c.scope.tenant_id
    checks = [json_format.MessageToDict(s) for s in req.check_results]
    # The harness reports check outcomes as {"source": "checks", "check_id", "result"}; other producers use "status".
    failed = [x for x in checks if str(x.get("status", x.get("result", "failed"))).lower()
              not in ("passed", "pass", "ok", "success", "not_run", "skipped")]
    src = "command"
    if failed:
        kind = str(failed[0].get("kind") or failed[0].get("source") or "command").lower()
        src = _ALIASES.get(kind, kind if kind in _SOURCES else "command")
    first = failed[0] if failed else {}

    def texts(key: str) -> str | None:
        vals = [str(x[key]) for x in failed if x.get(key)]
        return "\n".join(vals) or None

    tests: list[FailingTest] = []
    for x in failed:
        for t in x.get("failing_tests") or []:
            tests.append(FailingTest(t) if isinstance(t, str) else FailingTest(str(t.get("test_id") or t.get("id")),
                                                                                message=t.get("message")))
    code = req.error_code.removeprefix("ERROR_CODE_") or None
    verdict = first.get("policy_verdict")
    gate = first.get("gate")
    exit_code = first.get("exit_code")
    fi = FailureInput(
        tenant_id=tenant, task_id=c.task_id, attempt=req.attempt, source=src,  # type: ignore[arg-type]
        exit_code=int(exit_code) if exit_code is not None else None, error_code=code,
        message=req.error_text or None, stdout=texts("stdout"),
        stderr="\n".join(p for p in (texts("stderr"), texts("output"), texts("detail")) if p) or None,
        stop_reason=first.get("stop_reason"),
        token_count=int(first["token_count"]) if first.get("token_count") is not None else None,
        max_context_tokens=int(first["max_context_tokens"]) if first.get("max_context_tokens") is not None else None,
        stall_detected=bool(first.get("stall_detected", False)),
        policy_decision=PolicyDecision(verdict, first.get("policy_decision_id"), first.get("policy_reason"))
        if verdict in ("allow", "ask", "deny", "transform") else None,
        gate_failure=GateFailure(str(gate), [str(r) for r in first.get("reasons") or
                                             [p for p in str(first.get("message") or "").split("; ") if p]],
                                 list(first.get("unmapped_ac_ids") or []), list(first.get("contradictory_ac_ids") or []))
        if gate else None,
        failing_tests=tests,
        command=Command(str(first["command"])) if first.get("command") else None,
        commit=first.get("commit") or c.base_commit or None,
        workspace_fingerprint=req.workspace_fingerprint or None,
        evidence_ids=[str(e) for x in failed for e in x.get("evidence_ids") or []],
        repo_id=c.repo_ref or None,
    )
    tier = RISK_FROM_PB.get(c.risk_tier, RiskTier.T1)
    runs = []
    for h in (json_format.MessageToDict(s) for s in req.history):
        if h.get("test_id") and h.get("commit") is not None and h.get("passed") is not None:
            runs.append(TestRun(str(h["test_id"]), str(h["commit"]), bool(h["passed"]), str(h.get("at", ""))))
    return fi, tier, (c.budget.repair_loops or None), runs


@dataclass
class AttributionDeps:
    service: FailureAttributionService

    @classmethod
    def from_settings(cls, settings: Settings | None = None, knowledge: Any | None = None) -> AttributionDeps:
        s = settings or get_settings()
        symbols = KnowledgeSymbolIndex(knowledge) if knowledge is not None else None
        engine = FailureAttributionEngine(EngineDeps(symbols=symbols, judge=LlmClosedQuestionJudge(default_llm(s)),
                                                     judge_mode="shadow"))
        return cls(FailureAttributionService(engine, PgAttributionStore()))


class AttributionServicer(ai_pb2_grpc.AttributionServiceServicer):  # type: ignore[misc]
    def __init__(self, deps: AttributionDeps) -> None:
        self.svc = deps.service

    def Attribute(self, request: ai_pb2.AttributionRequest, context: grpc.ServicerContext) -> ai_pb2.Attribution:
        if not request.contract.scope.tenant_id or not request.contract.task_id:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "contract.scope.tenant_id and contract.task_id required")
        fi, tier, max_loops, runs = failure_input_from_request(request)
        base = self.svc.engine
        if runs:  # per-request history merged with the configured provider
            parts: list[RunHistoryProvider] = [StaticRunHistory(runs)]
            if base.d.history is not None:
                parts.append(base.d.history)
            engine = FailureAttributionEngine(dataclasses.replace(base.d, history=_MergedHistory(parts)))
            svc = FailureAttributionService(engine, self.svc.store)
        else:
            svc = self.svc
        try:
            h = svc.handle_failure(fi, tier, max_loops)
        except NoAttributionError as exc:  # pragma: no cover - handle_failure always attributes first
            _abort(context, grpc.StatusCode.FAILED_PRECONDITION, str(exc))
        except ValueError as exc:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, str(exc))
        a, d = h.attribution, h.decision
        return ai_pb2.Attribution(
            attribution_id=a.attribution_id, failure_class=a.cls.value, confidence=a.confidence,
            decided_by=DECIDED_TO_PB[a.decided_by], root_cause=a.root_cause, root_cause_key=a.root_cause_key,
            signals=a.signals, similar_memory_ids=a.similar_memory_ids, recovery_kind=d.plan.kind.value,
            recovery_instructions=d.plan.instructions, refs=d.plan.refs, escalate=d.action != "recover",
        )


def register(server: grpc.Server, deps: Any) -> Iterable[str]:
    """Mount AttributionService. `deps`: AttributionDeps, or an object exposing `.attribution` (and optionally
    `.knowledge` with a `.service` KnowledgeService for DEPENDENCY_API checks), or None (built from settings)."""
    ad = deps if isinstance(deps, AttributionDeps) else getattr(deps, "attribution", None)
    if ad is None:
        kn = getattr(getattr(deps, "knowledge", None), "service", None)
        ad = AttributionDeps.from_settings(knowledge=kn)
    ai_pb2_grpc.add_AttributionServiceServicer_to_server(AttributionServicer(ad), server)
    return [SERVICE_NAME]
