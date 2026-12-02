"""gRPC AdoptionService (api/proto/msn/ai/v1/ai.proto `GetActive`): read-only view of the ACTIVE Loop C adoption of a
target for the caller's tenant — e.g. `router_weights:<name>` for the Go model router. found=false ⇒ the caller keeps
its built-in baseline. Only adopted payloads are returned (`learning.adopted.LoopCAdoptions`, TTL-cached).

`register(server, deps)` uses `deps.adoptions` (LoopCAdoptions) or builds one over `deps.loop_c`; without Loop C every
lookup answers found=false.
"""
from __future__ import annotations

from collections.abc import Iterable
from typing import Any

import grpc  # type: ignore[import-untyped,unused-ignore]
from google.protobuf import json_format, struct_pb2  # type: ignore[import-untyped,unused-ignore]
from msn.ai.v1 import ai_pb2, ai_pb2_grpc  # type: ignore[import-untyped,unused-ignore]

SERVICE_NAME = "msn.ai.v1.AdoptionService"
MAX_TARGET_LEN = 200


class AdoptionServicer(ai_pb2_grpc.AdoptionServiceServicer):  # type: ignore[misc]
    def __init__(self, adoptions: Any) -> None:
        self.adoptions = adoptions

    def GetActive(self, request: Any, context: Any) -> Any:
        tenant, target = request.scope.tenant_id, request.target.strip()
        if not tenant or not target or len(target) > MAX_TARGET_LEN:
            context.abort(grpc.StatusCode.INVALID_ARGUMENT, "scope.tenant_id and target (≤200 chars) are required")
        v = self.adoptions.active(tenant, target) if self.adoptions is not None else None
        if v is None:
            return ai_pb2.ActiveAdoption(found=False, target=target)
        st = struct_pb2.Struct()
        json_format.ParseDict(v.payload, st)
        return ai_pb2.ActiveAdoption(found=True, target=v.target, version=v.version, candidate_id=v.candidate_id,
                                     kind=v.kind, payload=st, adopted_at=v.adopted_at)


def register(server: Any, deps: Any) -> Iterable[str]:
    adoptions = getattr(deps, "adoptions", None)
    if adoptions is None and getattr(deps, "loop_c", None) is not None:
        from .adopted import LoopCAdoptions

        adoptions = LoopCAdoptions(deps.loop_c)
    ai_pb2_grpc.add_AdoptionServiceServicer_to_server(AdoptionServicer(adoptions), server)
    return [SERVICE_NAME]


__all__ = ["SERVICE_NAME", "AdoptionServicer", "register"]
