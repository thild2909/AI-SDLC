"""gRPC server bootstrap. Each subpackage exposes `register(server, deps)`; `serve()` mounts them all.

Subpackages add themselves to REGISTRARS in msn_ai/server_main.py (owned by the integrator), not here.
"""
from __future__ import annotations

from collections.abc import Callable, Iterable
from concurrent import futures
from typing import Any

import grpc
from grpc_health.v1 import health, health_pb2, health_pb2_grpc
from grpc_reflection.v1alpha import reflection

Registrar = Callable[[grpc.Server, Any], Iterable[str]]  # returns full service names registered


def build_server(registrars: Iterable[Registrar], deps: Any, port: int, max_workers: int = 16) -> grpc.Server:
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
    server.add_insecure_port(f"[::]:{port}")
    return server
