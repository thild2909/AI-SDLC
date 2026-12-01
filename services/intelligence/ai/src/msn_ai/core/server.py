"""gRPC server bootstrap. Each subpackage exposes `register(server, deps)`; `serve()` mounts them all.

Subpackages add themselves to REGISTRARS in msn_ai/server_main.py (owned by the integrator), not here.
"""
from __future__ import annotations

from collections.abc import Callable, Iterable
from concurrent import futures
from typing import Any, Literal, overload

import grpc
from grpc_health.v1 import health, health_pb2, health_pb2_grpc
from grpc_reflection.v1alpha import reflection

Registrar = Callable[[grpc.Server, Any], Iterable[str]]  # returns full service names registered


@overload
def build_server(registrars: Iterable[Registrar], deps: Any, port: int, max_workers: int = ...,
                 return_port: Literal[False] = ...) -> grpc.Server: ...
@overload
def build_server(registrars: Iterable[Registrar], deps: Any, port: int, max_workers: int = ...,
                 *, return_port: Literal[True]) -> tuple[grpc.Server, int]: ...


def build_server(registrars: Iterable[Registrar], deps: Any, port: int, max_workers: int = 32,
                 return_port: bool = False) -> grpc.Server | tuple[grpc.Server, int]:
    """Mount every registrar + gRPC health + reflection. `port=0` binds an ephemeral port; pass `return_port=True`
    to get `(server, bound_port)`. A port that cannot be bound raises instead of silently returning port 0."""
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=max_workers))
    names: list[str] = []
    for reg in registrars:
        names.extend(reg(server, deps))
    health_servicer = health.HealthServicer()
    health_pb2_grpc.add_HealthServicer_to_server(health_servicer, server)
    for n in names:
        health_servicer.set(n, health_pb2.HealthCheckResponse.SERVING)
    health_servicer.set("", health_pb2.HealthCheckResponse.SERVING)
    reflection.enable_server_reflection([*names, health.SERVICE_NAME, reflection.SERVICE_NAME], server)
    bound = server.add_insecure_port(f"[::]:{port}")
    if bound == 0:
        raise RuntimeError(f"gRPC: could not bind port {port}")
    return (server, bound) if return_port else server
