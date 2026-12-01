"""Production adapters for the engine ports.

- `KnowledgeSymbolIndex`: SymbolIndex over the KnowledgeService (in-process) — DEPENDENCY_API checks against the
  repository code index, the lockfile and the installed package source.
- `GrpcKnowledgeSymbolIndex`: same over gRPC `KnowledgeService.SymbolExists` (when knowledge runs in another process).
- `StaticRunHistory`: RunHistoryProvider over a list of test runs (e.g. the `history` field of AttributionRequest).
"""
from __future__ import annotations

from collections.abc import Sequence

from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2

from ..knowledge.model import KgError
from ..knowledge.service import UNVERIFIED, KnowledgeService
from .types import PackageInfo, SymbolInfo, TestRun


class KnowledgeSymbolIndex:
    def __init__(self, knowledge: KnowledgeService, default_repo_id: str | None = None) -> None:
        self._k = knowledge
        self._repo = default_repo_id

    def package_declared(self, tenant_id: str, repo_id: str | None, name: str) -> PackageInfo | None:
        rid = repo_id or self._repo
        if rid is None:
            return None
        try:
            r = self._k.symbol_check(tenant_id, rid, "", package=name)
        except KgError:
            return None
        return PackageInfo(bool(r.package_declared), r.locked_version)

    def symbol_exists(self, tenant_id: str, repo_id: str | None, module: str, symbol: str) -> SymbolInfo | None:
        rid = repo_id or self._repo
        if rid is None:
            return None
        pkg = "/".join(module.split("/")[:2]) if module.startswith("@") else module.split("/")[0]
        try:
            r = self._k.symbol_check(tenant_id, rid, symbol, package=pkg)
        except KgError:
            return None
        return None if r.exists is None else SymbolInfo(r.exists, r.locked_version)


class GrpcKnowledgeSymbolIndex:
    def __init__(self, stub: ai_pb2_grpc.KnowledgeServiceStub, default_repo_id: str | None = None) -> None:
        self._stub = stub
        self._repo = default_repo_id

    def _call(self, tenant_id: str, repo_id: str | None, symbol: str, package: str) -> ai_pb2.SymbolResult | None:
        rid = repo_id or self._repo
        if rid is None:
            return None
        try:
            res: ai_pb2.SymbolResult = self._stub.SymbolExists(ai_pb2.SymbolRequest(
                scope=common_pb2.TenantScope(tenant_id=tenant_id), repo_id=rid, symbol=symbol, package=package),
                timeout=10)
        except Exception:  # noqa: BLE001 - unknown, never a guess
            return None
        return res

    def package_declared(self, tenant_id: str, repo_id: str | None, name: str) -> PackageInfo | None:
        r = self._call(tenant_id, repo_id, "", name)
        return None if r is None else PackageInfo(bool(r.exists), r.locked_version or None)

    def symbol_exists(self, tenant_id: str, repo_id: str | None, module: str, symbol: str) -> SymbolInfo | None:
        pkg = "/".join(module.split("/")[:2]) if module.startswith("@") else module.split("/")[0]
        r = self._call(tenant_id, repo_id, symbol, pkg)
        if r is None or UNVERIFIED in r.locations:
            return None
        return SymbolInfo(bool(r.exists), r.locked_version or None)


class StaticRunHistory:
    def __init__(self, runs: Sequence[TestRun]) -> None:
        self._runs = list(runs)

    def history(self, tenant_id: str, test_ids: Sequence[str]) -> Sequence[TestRun]:
        return [r for r in self._runs if r.test_id in test_ids]
