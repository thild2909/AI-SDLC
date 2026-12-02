# mypy: disable-error-code="import-untyped", allow-subclassing-any
"""gRPC IntelligenceService (api/proto/msn/ai/v1/ai.proto): AssessRisk, Clarify, DraftSpec, PlanWork, ReplaySpec,
Discover, AnalyzeIncident (Monitoring Agent), DecomposeBacklog (Product Agent) and TriageDeployment (SE0 deployment
triage, msn_ai.ops). Every program call is an agent run of its role (agent_run.py), bound to the request's work item
(or incident)."""
from __future__ import annotations

from collections.abc import Callable
from typing import Any, NoReturn

import grpc
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2

from msn_ai.core.vocabulary import AUTONOMY_TO_PB, DECIDED_TO_PB, RISK_TO_PB, Autonomy, DecidedBy, RiskTier
from msn_ai.decision.profiles import cap_autonomy

from .agent_run import CURRENT_SCOPE, AgentRunner, RoleMemory, RunScope, default_run_recorder
from .convert import plan_to_pb, qa_from_pb, question_to_pb, spec_from_pb, spec_to_pb, tier_from_pb
from .decompose import DecomposeInput
from .describe import describe_tasks
from .engine import CURRENT_TENANT, ProductIntelligence
from .incident import Change, DeterministicRca, EvidenceRef, IncidentInput, Signal
from .spec import SpecBlocked


def _abort(context: grpc.ServicerContext, code: grpc.StatusCode, msg: str) -> NoReturn:
    context.abort(code, msg)
    raise RuntimeError(msg)  # unreachable: abort raises


def _tenant(scope: common_pb2.TenantScope, context: grpc.ServicerContext, work_item_id: str = "", *,
            subject_kind: str = "", subject_id: str = "") -> str:
    if not scope.tenant_id:
        _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "scope.tenant_id is required")
    CURRENT_TENANT.set(str(scope.tenant_id))  # every handler calls this first: DSPy programs run under this tenant
    # agent runs of this RPC are bound to its work item (reset on every call: server threads are reused)
    CURRENT_SCOPE.set(RunScope(tenant_id=str(scope.tenant_id), project_id=str(scope.project_id or ""),
                               work_item_id=work_item_id, subject_kind=subject_kind, subject_id=subject_id))
    return str(scope.tenant_id)


class IntelligenceServicer(ai_pb2_grpc.IntelligenceServiceServicer):
    def __init__(self, engine: ProductIntelligence, triage_agent: Callable[[str | None], Any] | None = None) -> None:
        """`triage_agent(mode)` → a msn_ai.ops DeploymentTriageAgent (None ⇒ TriageDeployment is UNIMPLEMENTED)."""
        self.engine = engine
        self.triage_agent = triage_agent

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
        tenant = _tenant(request.scope, context, request.work_item_id)
        if not request.request.strip():
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "request text is required")
        tier = self._tier(tenant, request.tier, request.request)
        res = self.engine.clarify(tenant, request.request, qa_from_pb(request.answered), tier)
        return ai_pb2.ClarifyResponse(ambiguity_score=res.ambiguity.score, threshold=res.threshold,
                                      questions=[question_to_pb(q) for q in res.questions],
                                      ready_for_spec=res.ready_for_spec)

    def DraftSpec(self, request: ai_pb2.DraftSpecRequest, context: grpc.ServicerContext) -> ai_pb2.SpecDraft:
        tenant = _tenant(request.scope, context, request.work_item_id)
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

    def Discover(self, request: ai_pb2.DiscoverRequest, context: grpc.ServicerContext) -> ai_pb2.DiscoveryBrief:
        """Discovery brief of the request (orchestrator wil-discovery-signoff; T3+ needs a human G0 sign-off on it)."""
        tenant = _tenant(request.scope, context, request.work_item_id)
        if not request.request.strip():
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "request text is required")
        tier = self._tier(tenant, request.tier, request.request)
        res = self.engine.discover(request.request, qa_from_pb(request.answered), tier)
        from google.protobuf import struct_pb2
        brief = struct_pb2.Struct()
        brief.update(res.brief.model_dump(mode="json"))
        return ai_pb2.DiscoveryBrief(brief=brief, ready=res.ready, phase=res.phase,
                                     gaps=[f"{g.topic.value}: {g.question}" for g in res.gaps],
                                     required_topics=[t.value for t in res.required])

    def PlanWork(self, request: ai_pb2.PlanWorkRequest, context: grpc.ServicerContext) -> ai_pb2.WorkPlan:
        _tenant(request.scope, context, request.work_item_id)
        tier = tier_from_pb(request.tier)
        if tier is None:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "tier is required for planning")
        try:
            spec, _ = spec_from_pb(request.spec, tier)
        except ValueError as exc:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, f"invalid spec: {exc}")
        plan = describe_tasks(self.engine.plan_work(spec, tier, request.work_item_id or "wi"), spec)
        return plan_to_pb(plan)

    def ReplaySpec(self, request: ai_pb2.ReplaySpecRequest, context: grpc.ServicerContext) -> ai_pb2.ReplayResult:
        _tenant(request.scope, context, request.work_item_id)
        try:
            spec, notes = spec_from_pb(request.spec)
        except ValueError as exc:
            return ai_pb2.ReplayResult(score=0.0, gaps=[f"spec invalid: {exc}"])
        res = self.engine.replay_spec(spec)
        return ai_pb2.ReplayResult(score=res.score, gaps=[*notes, *res.gaps])

    def AnalyzeIncident(self, request: ai_pb2.AnalyzeIncidentRequest,
                        context: grpc.ServicerContext) -> ai_pb2.IncidentAnalysis:
        """Monitoring Agent: root-cause hypotheses (proposal only; the platform never acts on them automatically)."""
        _tenant(request.scope, context, subject_kind="incident", subject_id=request.incident_id)
        if not request.incident_id or not request.title.strip():
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "incident_id and title are required")
        d = request.deterministic if request.HasField("deterministic") else None
        inp = IncidentInput(
            incident_id=request.incident_id, title=request.title, severity=request.severity or "sev3",
            classification=request.classification, environment=request.environment,
            suspected_release=request.suspected_release, first_seen_at=request.first_seen_at,
            signals=[Signal(name=s.name, kind=s.kind, source=s.source, message=s.message, observed_at=s.observed_at,
                            value=s.value, severity=s.severity, labels=dict(s.labels)) for s in request.signals],
            changes=[Change(ref=c.ref, work_item_id=c.work_item_id, title=c.title, risk_tier=c.risk_tier,
                            head_commit=c.head_commit, files=list(c.files), diff_summary=c.diff_summary)
                     for c in request.changes],
            deterministic=None if d is None else DeterministicRca(
                suspected_cause=d.suspected_cause, confidence=d.confidence, recommended_action=d.recommended_action,
                suspected_release_id=d.suspected_release_id, suspected_deployment_id=d.suspected_deployment_id,
                suspected_work_item_ids=list(d.suspected_work_item_ids),
                evidence=[EvidenceRef(kind=e.kind, ref=e.ref, summary=e.summary) for e in d.evidence]))
        res = self.engine.analyze_incident(inp)
        return ai_pb2.IncidentAnalysis(
            hypotheses=[ai_pb2.IncidentHypothesis(id=h.id, statement=h.statement, confidence=h.confidence,
                                                  evidence_refs=h.evidence_refs,
                                                  suspected_work_item_id=h.suspected_work_item_id,
                                                  suspected_change_ref=h.suspected_change_ref, category=h.category)
                        for h in res.hypotheses],
            recommended_action=res.recommended_action, summary=res.summary, notes=res.notes,
            decided_by=DECIDED_TO_PB[DecidedBy.MODEL if res.decided_by == "model" else DecidedBy.RULE],
            agent_run_id=res.agent_run_id)

    def DecomposeBacklog(self, request: ai_pb2.DecomposeBacklogRequest,
                         context: grpc.ServicerContext) -> ai_pb2.BacklogDecomposition:
        """Product Agent: epic → features / feature → stories (proposals; the platform creates only accepted items)."""
        _tenant(request.scope, context, request.work_item_id)
        kind = request.kind.strip().lower()
        if kind not in ("epic", "feature"):
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "kind must be epic or feature")
        if not request.title.strip():
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, "title is required")
        res = self.engine.decompose_backlog(DecomposeInput(
            work_item_id=request.work_item_id, kind=kind, title=request.title, description=request.description,
            attachment_texts=list(request.attachment_texts), child_kind=request.child_kind.strip().lower(),
            max_items=int(request.max_items or 0), existing_children=list(request.existing_children)))
        return ai_pb2.BacklogDecomposition(
            items=[ai_pb2.BacklogProposal(ref=p.ref, kind=p.kind, title=p.title, description=p.description,
                                          priority=p.priority, value_score=p.value_score,
                                          acceptance_criteria=p.acceptance_criteria, depends_on=p.depends_on,
                                          rationale=p.rationale) for p in res.items],
            decided_by=DECIDED_TO_PB[DecidedBy.MODEL if res.decided_by == "model" else DecidedBy.RULE],
            agent_run_id=res.agent_run_id, notes=res.notes)


    def TriageDeployment(self, request: ai_pb2.TriageDeploymentRequest,
                         context: grpc.ServicerContext) -> ai_pb2.DeploymentTriageReport:
        """SE0 deployment triage (gRPC twin of POST /v1/ops/triage): proposal only — never acts."""
        from pydantic import ValidationError

        from msn_ai.ops.convert import report_to_pb, request_from_pb

        tenant = _tenant(request.scope, context, subject_kind="deployment", subject_id=request.deployment_id)
        if self.triage_agent is None:
            _abort(context, grpc.StatusCode.UNIMPLEMENTED, "deployment triage is not configured")
        try:
            req, mode = request_from_pb(request)
        except ValidationError as exc:
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, f"invalid triage request: {exc.errors()[:5]}")
        if mode not in ("", "rule", "model"):
            _abort(context, grpc.StatusCode.INVALID_ARGUMENT, f"mode must be rule | model, got {mode!r}")
        report = self.triage_agent(mode or None).triage(req, tenant_id=tenant)  # type: ignore[misc]
        return report_to_pb(report, ai_pb2.DeploymentTriageReport())  # type: ignore[no-any-return]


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
    recorder = getattr(deps, "agent_run_recorder", None) or default_run_recorder(settings)
    memory = getattr(deps, "memory_manager", None)
    runner = AgentRunner(recorder=recorder, memory=RoleMemory(memory) if memory is not None else None)
    return ProductIntelligence(plane=default_plane(getattr(deps, "decision_plane", None)), lm=lm, runner=runner)


def register(server: grpc.Server, deps: Any) -> list[str]:
    from msn_ai.ops.http import agent_for

    ai_pb2_grpc.add_IntelligenceServiceServicer_to_server(
        IntelligenceServicer(build_engine(deps), triage_agent=lambda mode: agent_for(deps, mode)), server)
    return [ai_pb2.DESCRIPTOR.services_by_name["IntelligenceService"].full_name]
