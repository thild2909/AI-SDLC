"""gRPC `msn.ai.v1.ArchitectureService` (api/proto/msn/ai/v1/architecture.proto). `register(server, deps)` mounts it."""
from __future__ import annotations

import logging
from collections.abc import Callable, Iterable
from typing import Any, NoReturn

import grpc
from google.protobuf import json_format, struct_pb2
from msn.ai.v1 import architecture_pb2 as apb
from msn.ai.v1 import architecture_pb2_grpc as apb_grpc

from ..core.llm import default_llm
from .model import ArchitectureDraft
from .service import ArchitectService, ArchitectureError
from .settings import get_arch_settings

SERVICE_NAME = "msn.ai.v1.ArchitectureService"
log = logging.getLogger(__name__)
_STATUS = {"BAD_INPUT": grpc.StatusCode.INVALID_ARGUMENT, "NOT_FOUND": grpc.StatusCode.NOT_FOUND}


def _struct(d: dict[str, Any]) -> struct_pb2.Struct:
    s = struct_pb2.Struct()
    json_format.ParseDict(d, s)
    return s


def draft_to_pb(d: ArchitectureDraft) -> apb.ArchitectureDraft:
    return apb.ArchitectureDraft(
        diagrams=[apb.ArchitectureDiagram(key=g.key, kind=g.kind, title=g.title, model=_struct(g.model.to_wire()),
                                          mermaid=g.mermaid, sources=g.sources) for g in d.diagrams],
        links=[apb.ComponentCodeLink(component_key=lk.component_key, repo=lk.repo, paths=lk.paths, owners=lk.owners,
                                     source=lk.source) for lk in d.links],
        adrs=[apb.AdrDraft(title=a.title, context=a.context, decision=a.decision, consequences=a.consequences,
                           work_item_ids=a.work_item_ids,
                           options=[apb.AdrOption(title=o.title, pros=o.pros, cons=o.cons) for o in a.options])
              for a in d.adrs],
        summary=d.summary, warnings=d.warnings, generator=d.generator, source_digest=d.source_digest)


def _abort(ctx: grpc.ServicerContext, code: grpc.StatusCode, msg: str) -> NoReturn:
    ctx.abort(code, msg)
    raise AssertionError("unreachable")


def _call[R](ctx: grpc.ServicerContext, fn: Callable[[], R]) -> R:
    try:
        return fn()
    except ArchitectureError as exc:
        _abort(ctx, _STATUS.get(exc.code, grpc.StatusCode.INVALID_ARGUMENT), str(exc))
    except (ValueError, KeyError) as exc:
        _abort(ctx, grpc.StatusCode.INVALID_ARGUMENT, str(exc))


class ArchitectureServicer(apb_grpc.ArchitectureServiceServicer):  # type: ignore[misc]
    def __init__(self, svc: ArchitectService) -> None:
        self._svc = svc

    def GenerateFromRepo(self, request: Any, context: grpc.ServicerContext) -> apb.ArchitectureDraft:
        return draft_to_pb(_call(context, lambda: self._svc.generate_from_repo(
            tenant_id=request.scope.tenant_id, repo=request.repo, kinds=list(request.kinds),
            use_knowledge_graph=request.use_knowledge_graph)))

    def DraftFromSpec(self, request: Any, context: grpc.ServicerContext) -> apb.ArchitectureDraft:
        ctx = json_format.MessageToDict(request.context) if request.HasField("context") else None
        return draft_to_pb(_call(context, lambda: self._svc.draft_from_spec(
            tenant_id=request.scope.tenant_id, title=request.title, spec_text=request.spec_text,
            kinds=list(request.kinds), context=ctx, include_adrs=request.include_adrs,
            work_item_id=request.work_item_id)))


def service_from_deps(deps: Any) -> ArchitectService:
    extra = getattr(deps, "extra", None) or {}
    if isinstance(extra.get("architecture_service"), ArchitectService):
        svc: ArchitectService = extra["architecture_service"]
        return svc
    knowledge = getattr(getattr(deps, "knowledge", None), "service", None)
    llm = extra.get("architecture_llm")
    if llm is None:
        settings = getattr(deps, "settings", None)
        try:
            llm = default_llm(settings) if settings is not None else None
        except Exception as exc:  # noqa: BLE001 - drafting falls back to the rule twin
            log.warning("architecture llm unavailable: %s", exc)
    return ArchitectService(settings=get_arch_settings(), knowledge=knowledge, llm=llm)


def register(server: grpc.Server, deps: Any) -> Iterable[str]:
    apb_grpc.add_ArchitectureServiceServicer_to_server(ArchitectureServicer(service_from_deps(deps)), server)
    return [SERVICE_NAME]
