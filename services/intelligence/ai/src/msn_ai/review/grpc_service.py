"""gRPC `msn.review.v1.CodeReviewService` (Review, RecordFeedback), mounted by msn_ai.server_main.

deps contract (AiDeps): `review_agent` (CodeReviewAgent) when present, else built from the gateway LLM + the Rust guard
(`settings.guard_addr`); `memory_manager` (MemoryManager) for RecordFeedback.
"""
from __future__ import annotations

import logging
from collections.abc import Iterable
from typing import Any

import grpc  # type: ignore[import-untyped,unused-ignore]
from msn.review.v1 import review_pb2, review_pb2_grpc  # type: ignore[import-untyped,unused-ignore]

from .agent import CodeReviewAgent
from .diff import GrpcGuard
from .feedback import FindingFeedback, capture_review_feedback
from .types import Finding, ReviewInput, ReviewReport

log = logging.getLogger("msn_ai.review")
SERVICE_NAME = "msn.review.v1.CodeReviewService"
MAX_DIFF = 8 * 1024 * 1024


def _finding_pb(f: Finding) -> Any:
    return review_pb2.ReviewFinding(source=f.source, rule_id=f.rule_id, severity=f.severity, category=f.category, file=f.file, line=f.line,
                                    title=f.title, rationale=f.rationale, suggested_patch=f.suggested_patch)


def report_to_pb(r: ReviewReport) -> Any:
    return review_pb2.ReviewReport(
        findings=[_finding_pb(f) for f in r.findings],
        checks=[review_pb2.SecurityCheck(method=c.method, result=c.result, examined=c.examined, total=c.total, summary=c.summary,
                                         findings=[_finding_pb(f) for f in c.findings], rule_set_version=c.rule_set_version,
                                         limitations=list(c.limitations)) for c in r.checks],
        llm_status=r.llm_status, llm_model=r.llm_model, llm_error=r.llm_error, analyzers=list(r.analyzers), guard_used=r.guard_used)


class CodeReviewServicer(review_pb2_grpc.CodeReviewServiceServicer):  # type: ignore[misc]
    def __init__(self, agent: CodeReviewAgent, memory_manager: Any = None) -> None:
        self.agent, self.memory = agent, memory_manager

    def Review(self, request: Any, context: Any) -> Any:
        if not request.scope.tenant_id or not request.change_set_id:
            context.abort(grpc.StatusCode.INVALID_ARGUMENT, "scope.tenant_id and change_set_id are required")
        if len(request.unified_diff.encode("utf-8")) > MAX_DIFF:
            context.abort(grpc.StatusCode.INVALID_ARGUMENT, "diff too large")
        inp = ReviewInput(tenant_id=request.scope.tenant_id, project_id=request.scope.project_id, principal=request.scope.principal,
                          change_set_id=request.change_set_id, revision=max(1, request.revision), unified_diff=request.unified_diff,
                          task_id=request.task_id, risk_tier=request.risk_tier or "T1", skip_llm=request.skip_llm,
                          acceptance_criteria=tuple(request.acceptance_criteria), title=request.title,
                          preview_url=getattr(request, "preview_url", ""))
        return report_to_pb(self.agent.review(inp))

    def RecordFeedback(self, request: Any, context: Any) -> Any:
        if self.memory is None:
            context.abort(grpc.StatusCode.UNAVAILABLE, "memory engine not configured")
        if not request.scope.tenant_id or not request.reason.strip() or not request.finding_id:
            context.abort(grpc.StatusCode.INVALID_ARGUMENT, "scope.tenant_id, finding_id and reason are required")
        try:
            u = capture_review_feedback(self.memory, FindingFeedback(
                tenant_id=request.scope.tenant_id, project_id=request.scope.project_id, finding_id=request.finding_id, change_set_id=request.change_set_id,
                rule_id=request.rule_id, category=request.category, severity=request.severity, file=request.file, title=request.title,
                reason=request.reason, decided_by=request.decided_by or request.scope.principal))
        except Exception as exc:  # noqa: BLE001 - memory admission refusals are reported, not crashed on
            code = getattr(exc, "code", "")
            context.abort(grpc.StatusCode.INVALID_ARGUMENT if code in ("INVALID_INPUT", "POLICY_DENY") else grpc.StatusCode.INTERNAL, f"memory capture failed: {exc}")
        return review_pb2.ReviewFeedbackResponse(memory_id=u.memory_id, lifecycle_status=str(getattr(u.lifecycle_status, "value", u.lifecycle_status)))


def default_agent(deps: Any) -> CodeReviewAgent:
    from msn_ai.core.llm import default_llm
    settings = getattr(deps, "settings", None)
    from .iac import ExternalScanners
    # Checkov / tfsec / trivy are used for iac_scan only when present on PATH (MSN_IAC_EXTERNAL=0 disables)
    from .osv import OsvSource
    from .semgrep import SemgrepScanner
    # Semgrep (PATH / MSN_SEMGREP_BIN) merged into sast; OSV.dev (cached, offline fallback; MSN_OSV=off) into sca
    return CodeReviewAgent(default_llm(settings), GrpcGuard(settings.guard_addr if settings else None), iac_external=ExternalScanners.detect(),
                           semgrep=SemgrepScanner.detect(), osv=OsvSource.from_env())


def register(server: Any, deps: Any) -> Iterable[str]:
    agent = getattr(deps, "review_agent", None) or (getattr(deps, "extra", {}) or {}).get("review_agent") or default_agent(deps)
    review_pb2_grpc.add_CodeReviewServiceServicer_to_server(CodeReviewServicer(agent, getattr(deps, "memory_manager", None)), server)
    return [SERVICE_NAME]
