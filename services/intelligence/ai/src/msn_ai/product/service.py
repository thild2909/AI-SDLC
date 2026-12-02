# mypy: disable-error-code="import-untyped", allow-subclassing-any
"""gRPC IntelligenceService (api/proto/msn/ai/v1/ai.proto): AssessRisk, Clarify, DraftSpec, PlanWork, ReplaySpec."""
from __future__ import annotations

from typing import Any, NoReturn

import grpc
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2

from msn_ai.core.vocabulary import AUTONOMY_TO_PB, DECIDED_TO_PB, RISK_TO_PB, Autonomy, RiskTier
from msn_ai.decision.profiles import cap_autonomy

from .convert import plan_to_pb, qa_from_pb, question_to_pb, spec_from_pb, spec_to_pb, tier_from_pb
from .engine import CURRENT_TENANT, ProductIntelligence
from .spec import SpecBlocked


def _abort(context: grpc.ServicerContext, code: grpc.StatusCode, msg: str) -> NoReturn:
    context.abort(code, msg)
    raise RuntimeError(msg)  # unreachable: abort raises


def _tenant(scope: common_pb2.TenantScope, context: grpc.ServicerContext) -> str:
    if not scope.tenant_id:
        _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "scope.tenant_id is required")
    CURRENT_TENANT.set(str(scope.tenant_id))  # every handler calls this first: DSPy programs run under this tenant
    return str(scope.tenant_id)


class IntelligenceServicer(ai_pb2_grpc.IntelligenceServiceServicer):
    def __init__(self, engine: ProductIntelligence) -> None:
        self.engine = engine

    def _tier(self, tenant: str, value: int, request_text: str) -> RiskTier:
        return tier_from_pb(value) or self.engine.assess_risk(tenant, request_text).decision

    def AssessRisk(self, request: ai_pb2.AssessRiskRequest, context: grpc.ServicerContext) -> ai_pb2.RiskAssessment:
        tenant = _tenant(request.scope, context)
        override: RiskTier | None = None
        if request.human_override:
            try:
                override = RiskTier(request.human_override.strip().upper())
            except ValueError:
                _abort(context, grpc.StatusCode.INVALID_ARGUMENT, f"human_override must be T0..T4, got "
                                                                  f"{request.human_override!r}")
        rec = self.engine.assess_risk(tenant, request.title, request.description, list(request.touched_paths),
                                      human_override=override, override_by=request.scope.principal or "user:unknown")
        # intake: intent judgment (pre-fills the work item kind) + injection/jailbreak flag. RiskAssessment has no
        # intake fields (contract gap) → appended as `intake:` lines after the risk reasons.
        intake = self.engine.intake(tenant, f"{request.title}\n{request.description}".strip(),
                                    subject_id=request.title[:80])
        return ai_pb2.RiskAssessment(tier=RISK_TO_PB[rec.decision], decided_by=DECIDED_TO_PB[rec.decided_by],
                                     reasons=[*rec.reasons, *intake.notes()],
                                     max_autonomy=AUTONOMY_TO_PB[cap_autonomy(Autonomy.L4, rec.decision)])

    def Clarify(self, request: ai_pb2.ClarifyRequest, context: grpc.ServicerContext) -> ai_pb2.ClarifyResponse:
        tenant = _tenant(request.scope, context)
        if not request.request.strip():
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "request text is required")
        tier = self._tier(tenant, request.tier, request.request)
        res = self.engine.clarify(tenant, request.request, qa_from_pb(request.answered), tier)
        return ai_pb2.ClarifyResponse(ambiguity_score=res.ambiguity.score, threshold=res.threshold,
                                      questions=[question_to_pb(q) for q in res.questions],
                                      ready_for_spec=res.ready_for_spec)

    def DraftSpec(self, request: ai_pb2.DraftSpecRequest, context: grpc.ServicerContext) -> ai_pb2.SpecDraft:
        tenant = _tenant(request.scope, context)
        tier = self._tier(tenant, request.tier, request.request)
        try:
            spec = self.engine.draft_spec(request.request, qa_from_pb(request.answered), tier)
        except SpecBlocked as exc:
            _abort(context, grpc.StatusCode.FAILED_PRECONDITION, f"BLOCKED_SPEC: {exc}")
        import logging
        blocking = [q for q in spec.open_questions if q.blocking]
        logging.getLogger("msn_ai.product").info(
            "DraftSpec tier=%s answered=%d acs=%d behaviours=%d blocking_oqs=%d %s", tier.value, len(request.answered),
            len(spec.acceptance), len(spec.behaviours), len(blocking),
            [(q.dimension.value if q.dimension else None, q.text[:60]) for q in blocking[:6]])
        return spec_to_pb(spec)

    def PlanWork(self, request: ai_pb2.PlanWorkRequest, context: grpc.ServicerContext) -> ai_pb2.WorkPlan:
        _tenant(request.scope, context)
        tier = tier_from_pb(request.tier)
        if tier is None:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "tier is required for planning")
        try:
            spec, _ = spec_from_pb(request.spec, tier)
        except ValueError as exc:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, f"invalid spec: {exc}")
        plan = self.engine.plan_work(spec, tier, request.work_item_id or "wi")
        return plan_to_pb(plan)

    def ReplaySpec(self, request: ai_pb2.ReplaySpecRequest, context: grpc.ServicerContext) -> ai_pb2.ReplayResult:
        _tenant(request.scope, context)
        try:
            spec, notes = spec_from_pb(request.spec)
        except ValueError as exc:
            return ai_pb2.ReplayResult(score=0.0, gaps=[f"spec invalid: {exc}"])
        res = self.engine.replay_spec(spec)
        return ai_pb2.ReplayResult(score=res.score, gaps=[*notes, *res.gaps])


def build_engine(deps: Any) -> ProductIntelligence:
    from msn_ai.core.llm import dspy_lm
    from msn_ai.core.settings import get_settings
    from msn_ai.decision import default_plane

    engine = getattr(deps, "product_engine", None)
    if isinstance(engine, ProductIntelligence):
        return engine
    settings = getattr(deps, "settings", None) or get_settings()
    lm = getattr(deps, "dspy_lm", None)
    if lm is None and settings.llm_mode != "fake":
        lm = dspy_lm(settings)
    return ProductIntelligence(plane=default_plane(getattr(deps, "decision_plane", None)), lm=lm)


def register(server: grpc.Server, deps: Any) -> list[str]:
    ai_pb2_grpc.add_IntelligenceServiceServicer_to_server(IntelligenceServicer(build_engine(deps)), server)
    return [ai_pb2.DESCRIPTOR.services_by_name["IntelligenceService"].full_name]
