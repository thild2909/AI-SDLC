"""gRPC MemoryService (api/proto/msn/ai/v1/ai.proto) over MemoryManager. `register(server, deps)` mounts it (core/server.py).

Actor = TenantScope (tenant, project, principal, role) + optional invocation metadata `x-msn-agent-run-id`.
Errors: MemoryError → gRPC status (NOT_FOUND, INVALID_ARGUMENT, PERMISSION_DENIED, ABORTED, FAILED_PRECONDITION) with
trailing metadata `x-msn-error-code` / `x-msn-error-reason`.
"""
from __future__ import annotations

import logging
from collections.abc import Iterable
from typing import Any

import grpc  # type: ignore[import-untyped,unused-ignore]
from google.protobuf import json_format, struct_pb2  # type: ignore[import-untyped,unused-ignore]
from msn.ai.v1 import ai_pb2, ai_pb2_grpc  # type: ignore[import-untyped,unused-ignore]
from msn.common.v1 import common_pb2  # type: ignore[import-untyped,unused-ignore]

from msn_ai.core.settings import Settings, get_settings
from msn_ai.core.vocabulary import ROLE_FROM_PB, TRUST_FROM_PB, TRUST_TO_PB, AgentRole

from .embedding import Embedder, GatewayEmbedder, HashingEmbedder
from .errors import MemoryError
from .extractors import DEFAULT_EXTRACTOR_IDS, TaskEpisode, capture_task_end
from .manager import MemoryManager
from .types import (
    ConsolidationMode,
    EvidenceRefInput,
    MemoryActor,
    MemoryDomain,
    MemoryForm,
    MemoryScope,
    MemorySelector,
    MemoryUnit,
    RetrievedMemory,
    RetrieveQuery,
    SelectExpired,
    SelectIds,
    SelectProject,
    SelectSubject,
    SelectTask,
    SelectTenant,
    WriteInput,
)

log = logging.getLogger(__name__)
SERVICE_NAME = "msn.ai.v1.MemoryService"

_GRPC_CODE = {
    "NOT_FOUND": "NOT_FOUND", "BAD_INPUT": "INVALID_ARGUMENT", "POLICY_DENY": "PERMISSION_DENIED",
    "PERMISSION_DENIED": "PERMISSION_DENIED", "CONFLICT": "ABORTED", "APPROVAL_REQUIRED": "FAILED_PRECONDITION",
}


def to_struct(d: Any) -> Any:
    s = struct_pb2.Struct()
    if isinstance(d, dict):
        json_format.ParseDict(d, s)
    else:
        json_format.ParseDict({"value": d}, s)
    return s


def from_struct(s: Any) -> dict[str, Any]:
    out: dict[str, Any] = json_format.MessageToDict(s, preserving_proto_field_name=True)
    return out


#: Harness run outcomes (services/execution-plane/harness-runner loop.Outcome) that count as a successful episode. The harness never
#: reports "completed" (only the orchestrator completes after gates); "ready_for_verification" is its best outcome.
_SUCCESS_OUTCOMES = frozenset({"success", "ready_for_verification", "completed", "verified", "passed"})


def harness_outcome(raw: str) -> str:
    """Map a harness / orchestrator outcome string to the episode outcome (success | failure)."""
    v = (raw or "").strip().lower().removeprefix("outcome_")
    return "success" if v in _SUCCESS_OUTCOMES else "failure"


def actor_from(scope: Any, context: Any = None) -> MemoryActor:
    role = ROLE_FROM_PB.get(scope.role)
    if role is None:
        raise MemoryError("INVALID_INPUT", "scope.role is required")
    run_id = None
    if context is not None:
        for k, v in context.invocation_metadata() or ():
            if k == "x-msn-agent-run-id" and v:
                run_id = str(v)
    if not scope.tenant_id or not scope.principal:
        raise MemoryError("INVALID_INPUT", "scope.tenant_id and scope.principal are required")
    return MemoryActor(tenant_id=scope.tenant_id, project_id=scope.project_id or None, principal=scope.principal,
                       agent_run_id=run_id, role=AgentRole(role))


def unit_to_pb(u: MemoryUnit) -> Any:
    return ai_pb2.MemoryUnit(
        memory_id=u.memory_id, version=u.version, tenant_id=u.tenant_id, project_id=u.project_id or "",
        form=u.form.value, domain=u.domain.value, scope=u.scope.value, subject=u.subject, text=u.text,
        content=to_struct(u.content), lifecycle_status=u.lifecycle_status.value, trust=TRUST_TO_PB[u.trust_level],
        confidence=u.confidence or 0.0, evidence_ids=[e.evidence_id for e in u.evidence if not e.withdrawn_at],
        valid_from=u.valid_from, valid_until=u.valid_until or "")


def retrieved_to_pb(i: RetrievedMemory, tenant_id: str, project_id: str | None) -> Any:
    unit = ai_pb2.MemoryUnit(
        memory_id=i.memory_id, version=i.version, tenant_id=tenant_id, project_id=project_id or "",
        form=i.form.value, domain=i.domain.value, subject=i.subject, text=i.text, content=to_struct(i.content),
        lifecycle_status=i.lifecycle_status.value, trust=TRUST_TO_PB[i.trust_level], valid_from=i.valid_from,
        valid_until=i.valid_until or "")
    return ai_pb2.RetrievedMemory(memory=unit, score=i.score, framing="data" if i.untrusted else "reference",
                                  rendered=i.envelope)


def selector_from(d: dict[str, Any]) -> MemorySelector:
    kind = d.get("kind")
    if kind == "ids":
        return SelectIds([str(x) for x in d.get("ids", [])])
    if kind == "subject":
        return SelectSubject(str(d["subject"]), d.get("project_id"))
    if kind == "project":
        return SelectProject(str(d["project_id"]))
    if kind == "tenant":
        return SelectTenant()
    if kind == "expired":
        return SelectExpired(d.get("as_of"))
    if kind == "task":
        return SelectTask(str(d["task_id"]))
    raise MemoryError("INVALID_INPUT", f"unknown selector kind {kind!r} (ids|subject|project|tenant|expired|task)")


def _abort(context: Any, e: MemoryError) -> None:
    code = getattr(grpc.StatusCode, _GRPC_CODE.get(e.code, "INVALID_ARGUMENT"))
    context.set_trailing_metadata((("x-msn-error-code", e.code), ("x-msn-error-reason", e.reason)))
    context.abort(code, str(e))


SOURCE_KINDS = frozenset({"file", "config", "adr", "spec", "iac", "code_index", "url"})


def checkpoint_to_pb(cp: Any) -> Any:
    if cp is None:
        return ai_pb2.WorkingCheckpoint(found=False)
    state = cp.state if isinstance(cp.state, dict) else {"value": cp.state}
    return ai_pb2.WorkingCheckpoint(found=True, task_id=cp.task_id, memory_id=cp.memory_id, version=cp.version,
                                    seq=cp.seq, label=cp.label or "", state=to_struct(state), at=cp.at,
                                    source=cp.source)


class MemoryServicer(ai_pb2_grpc.MemoryServiceServicer):  # type: ignore[misc]
    def __init__(self, manager: MemoryManager, working: Any = None) -> None:
        self.m = manager
        #: msn_ai.memory.working.WorkingMemory — per-run scratch store (Redis hot path + Postgres fallback)
        if working is None:
            from .working import WorkingMemory

            working = WorkingMemory(manager)
        self.working = working

    def _call(self, context: Any, fn: Any) -> Any:
        try:
            return fn()
        except MemoryError as e:
            _abort(context, e)
        except ValueError as e:  # pydantic validation of request fields
            context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(e))
        return None

    def Write(self, request: Any, context: Any) -> Any:
        def run() -> Any:
            actor = actor_from(request.scope, context)
            mu = request.memory
            content: Any = from_struct(mu.content) if mu.HasField("content") else None
            trust = TRUST_FROM_PB.get(mu.trust)
            u = self.m.write(WriteInput(
                actor=actor, idempotency_key=request.idempotency_key, form=MemoryForm(mu.form or "semantic"),
                domain=MemoryDomain(mu.domain), scope=MemoryScope(mu.scope or ("project" if actor.project_id else "tenant")),
                subject=mu.subject, content=content, text=mu.text or None,
                evidence_refs=[EvidenceRefInput(evidence_id=e) for e in mu.evidence_ids],
                source_trust=trust, confidence=mu.confidence or None, valid_from=mu.valid_from or None,
                valid_until=mu.valid_until or None, run_tenants=list(request.touched_tenants) or None))
            return unit_to_pb(u)
        return self._call(context, run)

    def Retrieve(self, request: Any, context: Any) -> Any:
        def run() -> Any:
            actor = actor_from(request.scope, context)
            profile_id = self.m.resolve_profile(actor.tenant_id, actor.role, request.profile_id or None).profile_id
            r = self.m.retrieve(RetrieveQuery(
                actor=actor, task_contract_ref=request.task_id or "unknown", profile_id=profile_id,
                query=request.query or None, token_budget=request.token_budget, as_of=request.as_of or None,
                components=list(request.components) or None))
            return ai_pb2.RetrieveResponse(
                items=[retrieved_to_pb(i, actor.tenant_id, actor.project_id) for i in r.items],
                conflicts=[to_struct(c.model_dump(mode="json", exclude_none=True)) for c in r.conflicts],
                abstained=r.abstained, retrieval_id=r.retrieval_id)
        return self._call(context, run)

    def Transition(self, request: Any, context: Any) -> Any:
        return self._call(context, lambda: unit_to_pb(self.m.transition(
            actor_from(request.scope, context), request.memory_id, request.to,
            [EvidenceRefInput(evidence_id=e) for e in request.evidence_ids], request.reason)))

    def Forget(self, request: Any, context: Any) -> Any:
        def run() -> Any:
            if request.reason not in ("expiry", "erasure", "rejection", "offboarding"):
                raise MemoryError("INVALID_INPUT", "reason must be expiry|erasure|rejection|offboarding")
            res = self.m.forget(actor_from(request.scope, context), selector_from(from_struct(request.selector)),
                                request.reason, request.hard)
            return ai_pb2.ForgetResponse(affected=res.affected, audit_id=res.audit_id)
        return self._call(context, run)

    def Explain(self, request: Any, context: Any) -> Any:
        return self._call(context, lambda: to_struct(self.m.explain(
            actor_from(request.scope, context), request.memory_id).model_dump(mode="json", exclude_none=True)))

    def Feedback(self, request: Any, context: Any) -> Any:
        if request.signal not in ("used", "helpful", "irrelevant", "wrong"):
            return common_pb2.Error(code=common_pb2.ERROR_CODE_BAD_INPUT, message="signal must be used|helpful|irrelevant|wrong")
        try:
            self.m.feedback(actor_from(request.scope, context), request.retrieval_id, request.memory_id, request.signal)
        except MemoryError as e:
            return common_pb2.Error(code=getattr(common_pb2, f"ERROR_CODE_{e.code}"), message=str(e), hint=e.hint or "")
        return common_pb2.Error()

    def CaptureTaskEnd(self, request: Any, context: Any) -> Any:
        def run() -> Any:
            ep = from_struct(request.episode) if request.HasField("episode") else {}
            outcome = harness_outcome(request.outcome)
            if outcome == "failure" and not ep.get("error") and ep.get("summary"):
                ep = {**ep, "error": ep["summary"]}
            episode = TaskEpisode.model_validate({**ep, "task_id": request.task_id, "outcome": outcome,
                                                  "evidence_ids": [*ep.get("evidence_ids", []), *request.evidence_ids]})
            actor = actor_from(request.scope, context)
            res = capture_task_end(self.m, actor, episode)
            # learning loop: task outcome → every retrieval that served this task (memory utility A/B, feedback)
            try:
                fb = {str(k): str(v) for k, v in (ep.get("memory_feedback") or {}).items()
                      if str(v) in ("used", "helpful", "irrelevant", "wrong")}
                self.m.record_task_outcome(actor, request.task_id, outcome,
                                           [str(x) for x in ep.get("retrieval_ids") or []], fb)  # type: ignore[arg-type]
            except MemoryError as exc:
                log.warning("task outcome not recorded for %s: %s", request.task_id, exc)
            return ai_pb2.CaptureResponse(candidate_ids=res.candidate_ids)
        return self._call(context, run)

    def Consolidate(self, request: Any, context: Any) -> Any:
        def run() -> Any:
            actor = actor_from(request.scope, context)
            mode: ConsolidationMode = "batch" if request.mode == "batch" else "incremental"
            if request.mode not in ("", "incremental", "batch"):
                raise MemoryError("INVALID_INPUT", "mode must be incremental|batch")
            rep = self.m.consolidate(actor, MemoryScope.PROJECT if actor.project_id else MemoryScope.TENANT, mode)
            return ai_pb2.ConsolidateResponse(job_id=rep.job_id, patterns=len(rep.clusters),
                                              skill_proposals=len(rep.proposals))
        return self._call(context, run)

    # ------------------------------------------------------------------ working memory (per-run scratch)
    def CheckpointWorking(self, request: Any, context: Any) -> Any:
        def run() -> Any:
            actor = actor_from(request.scope, context)
            state = from_struct(request.state) if request.HasField("state") else {}
            return checkpoint_to_pb(self.working.checkpoint(actor, request.task_id, state, request.label or None))
        return self._call(context, run)

    def RestoreWorking(self, request: Any, context: Any) -> Any:
        def run() -> Any:
            actor = actor_from(request.scope, context)
            if not request.task_id.strip():
                raise MemoryError("INVALID_INPUT", "task_id is required")
            return checkpoint_to_pb(self.working.restore(actor, request.task_id, request.seq or None))
        return self._call(context, run)

    def EndWorking(self, request: Any, context: Any) -> Any:
        def run() -> Any:
            actor = actor_from(request.scope, context)
            if not request.task_id.strip():
                raise MemoryError("INVALID_INPUT", "task_id is required")
            res = self.working.end(actor, request.task_id)
            return ai_pb2.ForgetResponse(affected=res.affected, audit_id=res.audit_id)
        return self._call(context, run)

    # ------------------------------------------------------------------ authoritative source changed
    def SourceChanged(self, request: Any, context: Any) -> Any:
        def run() -> Any:
            if request.kind not in SOURCE_KINDS:
                raise MemoryError("INVALID_INPUT", f"kind must be one of {'|'.join(sorted(SOURCE_KINDS))}")
            if not request.ref.strip():
                raise MemoryError("INVALID_INPUT", "ref is required")
            rep = self.m.on_authoritative_source_changed(actor_from(request.scope, context), request.kind,
                                                         request.ref)
            return ai_pb2.SourceChangedResponse(checked=rep.checked, consistent=rep.consistent,
                                                invalidated=rep.invalidated, unavailable=rep.unavailable)
        return self._call(context, run)


def default_embedder(settings: Settings | None = None) -> Embedder:
    s = settings or get_settings()
    return HashingEmbedder(s.embedding_dim) if s.llm_mode == "fake" else GatewayEmbedder(s)


def build_default_manager(settings: Settings | None = None) -> MemoryManager:
    """Production wiring: PgMemoryStore (core pool, RLS), gateway/hashing embedder, Redis cache invalidation,
    rule extractors. Other collaborators (verifier, graph, events) are injected by the integrator via deps."""
    from .cache import RedisMemoryCache
    from .store.pg_store import PgMemoryStore

    s = settings or get_settings()
    return MemoryManager(PgMemoryStore(), embedder=default_embedder(s), invalidators=[RedisMemoryCache(url=s.redis_url)],
                         rule_extractors=DEFAULT_EXTRACTOR_IDS)


def register(server: Any, deps: Any) -> Iterable[str]:
    """Mount MemoryService. `deps.memory_manager` (MemoryManager) is used when present, else production defaults;
    `deps.working_memory` (WorkingMemory, Redis-cached in production) backs the *Working RPCs."""
    manager = getattr(deps, "memory_manager", None) or build_default_manager(getattr(deps, "settings", None))
    ai_pb2_grpc.add_MemoryServiceServicer_to_server(
        MemoryServicer(manager, getattr(deps, "working_memory", None)), server)
    return [SERVICE_NAME]
