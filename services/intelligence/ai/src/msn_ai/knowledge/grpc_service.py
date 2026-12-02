"""gRPC KnowledgeService (api/proto/msn/ai/v1/ai.proto). `register(server, deps)` mounts it."""
from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Any, NoReturn, TypeVar

import grpc
from google.protobuf import json_format, struct_pb2
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2

from ..core.settings import Settings, get_settings
from .graph import KnowledgeGraph
from .model import KgError
from .rag.embedder import Embedder, embedder_from_settings
from .rag.index import CodeSearchIndex
from .service import KnowledgeService

SERVICE_NAME = "msn.ai.v1.KnowledgeService"
T = TypeVar("T")

_STATUS = {"BAD_INPUT": grpc.StatusCode.INVALID_ARGUMENT, "NOT_FOUND": grpc.StatusCode.NOT_FOUND,
           "POLICY_DENY": grpc.StatusCode.PERMISSION_DENIED, "CONFLICT": grpc.StatusCode.ALREADY_EXISTS}
_ERR = {"BAD_INPUT": common_pb2.ERROR_CODE_BAD_INPUT, "NOT_FOUND": common_pb2.ERROR_CODE_NOT_FOUND,
        "POLICY_DENY": common_pb2.ERROR_CODE_POLICY_DENY, "CONFLICT": common_pb2.ERROR_CODE_CONFLICT}


def to_struct(d: dict[str, Any]) -> struct_pb2.Struct:
    s = struct_pb2.Struct()
    json_format.ParseDict(_jsonable(d), s)
    return s


def _jsonable(v: Any) -> Any:
    if isinstance(v, dict):
        return {str(k): _jsonable(x) for k, x in v.items()}
    if isinstance(v, (list, tuple, set)):
        return [_jsonable(x) for x in v]
    if v is None or isinstance(v, (str, bool, int, float)):
        return v
    return str(v)


def _abort(ctx: grpc.ServicerContext, code: grpc.StatusCode, msg: str) -> NoReturn:
    ctx.abort(code, msg)
    raise AssertionError("unreachable")


def _tenant(scope: common_pb2.TenantScope, ctx: grpc.ServicerContext) -> str:
    if not scope.tenant_id:
        _abort(ctx, grpc.StatusCode.INVALID_ARGUMENT, "scope.tenant_id is required")
    return str(scope.tenant_id)


def _call(ctx: grpc.ServicerContext, fn: Callable[[], T]) -> T:
    try:
        return fn()
    except KgError as exc:
        _abort(ctx, _STATUS.get(exc.code, grpc.StatusCode.INTERNAL), str(exc))
    except (ValueError, KeyError) as exc:
        _abort(ctx, grpc.StatusCode.INVALID_ARGUMENT, str(exc))


@dataclass
class KnowledgeDeps:
    service: KnowledgeService

    @classmethod
    def from_settings(cls, settings: Settings | None = None, embedder: Embedder | None = None) -> KnowledgeDeps:
        from .pg_store import PgKgStore

        s = settings or get_settings()
        store = PgKgStore.connect(s.database_url)
        emb = embedder or embedder_from_settings(s)
        return cls(KnowledgeService(KnowledgeGraph(store), CodeSearchIndex(emb)))


class KnowledgeServicer(ai_pb2_grpc.KnowledgeServiceServicer):  # type: ignore[misc]
    def __init__(self, deps: KnowledgeDeps) -> None:
        self.svc = deps.service

    def IndexRepository(self, request: ai_pb2.IndexRequest, context: grpc.ServicerContext) -> ai_pb2.IndexResult:
        tenant = _tenant(request.scope, context)
        repo_id = request.repo_id or request.repo_path
        s = _call(context, lambda: self.svc.index_repository(
            tenant, repo_id, request.repo_path, project_id=request.scope.project_id or None,
            commit=request.commit or None))
        return ai_pb2.IndexResult(files=s.files, symbols=s.symbols, endpoints=s.endpoints, dependencies=s.dependencies,
                                  digest=s.digest)

    def Impact(self, request: ai_pb2.ImpactRequest, context: grpc.ServicerContext) -> ai_pb2.ImpactResult:
        tenant = _tenant(request.scope, context)
        hits = _call(context, lambda: self.svc.impact(tenant, request.node_kind, request.identity_key, request.depth,
                                                      list(request.kinds)))
        return ai_pb2.ImpactResult(nodes=[to_struct({
            "node_id": h.node.node_id, "kind": h.node.kind.value, "identity_key": h.node.identity_key,
            "depth": h.depth, "state": h.node.state}) for h in hits])

    def Traceability(self, request: ai_pb2.TraceRequest, context: grpc.ServicerContext) -> struct_pb2.Struct:
        tenant = _tenant(request.scope, context)
        if request.node_kind in ("project", "work_item"):
            # end-to-end chain (requirements -> ... -> feedback) for a project / epic / feature / story
            return to_struct(_call(context, lambda: self.svc.end_to_end_traceability(
                tenant, request.node_kind, request.identity_key)))
        rep = _call(context, lambda: self.svc.traceability(tenant, request.node_kind, request.identity_key))
        return to_struct(rep.to_dict())

    def SymbolExists(self, request: ai_pb2.SymbolRequest, context: grpc.ServicerContext) -> ai_pb2.SymbolResult:
        tenant = _tenant(request.scope, context)
        r = _call(context, lambda: self.svc.symbol_check(tenant, request.repo_id, request.symbol,
                                                         request.package or None))
        return ai_pb2.SymbolResult(exists=bool(r.exists), locked_version=r.locked_version or "",
                                   locations=r.locations)

    def Search(self, request: ai_pb2.SearchRequest, context: grpc.ServicerContext) -> ai_pb2.SearchResult:
        tenant = _tenant(request.scope, context)
        res = _call(context, lambda: self.svc.search_with_evidence(tenant, request.query, request.k,
                                                                   list(request.kinds)))
        # SearchResult has no envelope field for the evidence check (proto change requested); it travels as trailing
        # metadata: x-msn-evidence = sufficient | insufficient, x-msn-evidence-reason, x-msn-reranker.
        context.set_trailing_metadata((("x-msn-evidence", "sufficient" if res.evidence.sufficient else "insufficient"),
                                       ("x-msn-evidence-reason", res.evidence.reason),
                                       ("x-msn-reranker", res.reranker)))
        return ai_pb2.SearchResult(hits=[to_struct(h.to_dict()) for h in res.hits])

    def RecordExecution(self, request: struct_pb2.Struct, context: grpc.ServicerContext) -> common_pb2.Error:
        payload = json_format.MessageToDict(request)
        scope = payload.get("scope") or {}
        tenant = str(scope.get("tenant_id") or payload.get("tenant_id") or "")
        if not tenant:
            return common_pb2.Error(code=common_pb2.ERROR_CODE_BAD_INPUT, message="tenant_id is required")
        if scope.get("project_id") and not payload.get("project_id"):
            payload["project_id"] = scope["project_id"]
        try:
            if str(payload.get("mode") or "") == "projection":  # platform traceability projector (authoritative)
                counts = self.svc.record_projection(tenant, payload)
            else:
                counts = self.svc.record_execution(tenant, payload)
        except KgError as exc:
            return common_pb2.Error(code=_ERR.get(exc.code, common_pb2.ERROR_CODE_INTERNAL), message=str(exc))
        except (ValueError, KeyError) as exc:
            return common_pb2.Error(code=common_pb2.ERROR_CODE_BAD_INPUT, message=f"invalid payload: {exc}")
        return common_pb2.Error(code=common_pb2.ERROR_CODE_UNSPECIFIED,
                                message=f"recorded nodes={counts['nodes']} edges={counts['edges']} "
                                        f"anchors={counts['anchors']}")


def register(server: grpc.Server, deps: Any) -> Iterable[str]:
    """Mount KnowledgeService. `deps` may be a KnowledgeDeps, expose `.knowledge`, or be None (built from settings)."""
    kd = deps if isinstance(deps, KnowledgeDeps) else getattr(deps, "knowledge", None) or KnowledgeDeps.from_settings()
    ai_pb2_grpc.add_KnowledgeServiceServicer_to_server(KnowledgeServicer(kd), server)
    return [SERVICE_NAME]
