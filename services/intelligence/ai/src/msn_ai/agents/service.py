# mypy: disable-error-code="import-untyped", allow-subclassing-any
"""gRPC AgentGraphService (api/proto/msn/ai/v1/ai.proto): RunFeatureGraph, GetGraphRun, ResumeGraph."""
from __future__ import annotations

from typing import Any, NoReturn

import grpc
from google.protobuf import json_format
from msn.ai.v1 import ai_pb2, ai_pb2_grpc

from msn_ai.product.convert import ac_from_pb, plan_from_pb

from .graph import GraphConfig, GraphDeps
from .harness import GrpcHarness
from .runner import FeatureGraphRunner, GraphRunError, RunRequest, RunView

_CODES = {"not_found": grpc.StatusCode.NOT_FOUND, "permission_denied": grpc.StatusCode.PERMISSION_DENIED,
          "bad_input": grpc.StatusCode.FAILED_PRECONDITION}


def _abort(context: grpc.ServicerContext, code: grpc.StatusCode, msg: str) -> NoReturn:
    context.abort(code, msg)
    raise RuntimeError(msg)  # unreachable


def view_to_pb(v: RunView) -> ai_pb2.GraphRun:
    return ai_pb2.GraphRun(thread_id=v.thread_id, status=v.status, interrupt_reason=v.interrupt_reason, nodes=[
        ai_pb2.GraphNodeResult(task_id=n.task_id, status=n.status, outcome=n.outcome, evidence_ids=list(n.evidence_ids),
                               session_id=n.session_id, inbox_item_id=n.inbox_item_id, input_kind=n.input_kind,
                               head_commit=n.head_commit, diff_ref=n.diff_ref) for n in v.nodes])


class AgentGraphServicer(ai_pb2_grpc.AgentGraphServiceServicer):
    """`wait=False` (default in prod): runs execute on a worker pool and callers poll GetGraphRun; `wait=True`
    blocks until the graph finishes or interrupts (tests, small graphs)."""

    def __init__(self, runner: FeatureGraphRunner, wait: bool = False) -> None:
        self.runner = runner
        self.wait = wait

    def _call(self, context: grpc.ServicerContext, fn: Any, *args: Any) -> ai_pb2.GraphRun:
        try:
            return view_to_pb(fn(*args))
        except GraphRunError as exc:
            _abort(context, _CODES.get(exc.code, grpc.StatusCode.INTERNAL), str(exc))
        except ValueError as exc:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, str(exc))

    def RunFeatureGraph(self, request: ai_pb2.RunGraphRequest, context: grpc.ServicerContext) -> ai_pb2.GraphRun:
        if not request.scope.tenant_id or not request.work_item_id:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "scope.tenant_id and work_item_id are required")
        if not request.plan.tasks:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "plan has no tasks")
        try:
            plan = plan_from_pb(request.plan)
            acceptance = tuple(ac_from_pb(a, plan.risk_tier) for a in request.acceptance)
        except ValueError as exc:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, f"invalid plan: {exc}")
        req = RunRequest(tenant_id=request.scope.tenant_id, project_id=request.scope.project_id,
                         principal=request.scope.principal, work_item_id=request.work_item_id, plan=plan,
                         spec_id=request.spec_id, spec_version=request.spec_version, acceptance=acceptance,
                         repo_ref=request.repo_ref, base_commit=request.base_commit)
        return self._call(context, self.runner.start, req, self.wait)

    def GetGraphRun(self, request: ai_pb2.GraphRunRef, context: grpc.ServicerContext) -> ai_pb2.GraphRun:
        if not request.tenant_id or not request.thread_id:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "tenant_id and thread_id are required")
        return self._call(context, self.runner.get, request.tenant_id, request.thread_id)

    def ResumeGraph(self, request: ai_pb2.ResumeGraphRequest, context: grpc.ServicerContext) -> ai_pb2.GraphRun:
        if not request.ref.tenant_id or not request.ref.thread_id:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "ref.tenant_id and ref.thread_id are required")
        inp = json_format.MessageToDict(request.input)
        return self._call(context, self.runner.resume, request.ref.tenant_id, request.ref.thread_id, inp, self.wait)


def build_runner(deps: Any) -> FeatureGraphRunner:
    runner = getattr(deps, "graph_runner", None)
    if isinstance(runner, FeatureGraphRunner):
        return runner
    from msn_ai.core.settings import get_settings
    from msn_ai.decision import default_plane

    from .runner import postgres_checkpointer

    settings = getattr(deps, "settings", None) or get_settings()
    harness = getattr(deps, "harness", None) or GrpcHarness(grpc.insecure_channel(settings.harness_addr))
    checkpointer = getattr(deps, "checkpointer", None) or postgres_checkpointer(settings.database_url)
    graph_deps = GraphDeps(harness=harness, plane=default_plane(getattr(deps, "decision_plane", None)),
                           config=getattr(deps, "graph_config", None) or GraphConfig(),
                           on_verdict=getattr(deps, "verdict_recorder", None))
    return FeatureGraphRunner(deps=graph_deps, checkpointer=checkpointer)


def register(server: grpc.Server, deps: Any) -> list[str]:
    servicer = AgentGraphServicer(build_runner(deps), wait=bool(getattr(deps, "graph_wait", False)))
    ai_pb2_grpc.add_AgentGraphServiceServicer_to_server(servicer, server)
    return [ai_pb2.DESCRIPTOR.services_by_name["AgentGraphService"].full_name]
