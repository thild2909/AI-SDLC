"""AI process entrypoint: one gRPC server with every service, shared deps wiring, HTTP admin API (offline)."""
from __future__ import annotations

import os
import time
from typing import Any

import grpc
import httpx
import pytest
from grpc_health.v1 import health_pb2, health_pb2_grpc
from langgraph.checkpoint.memory import InMemorySaver
from msn.common.v1 import common_pb2 as cpb
from msn.harness.v1 import harness_pb2 as hpb

from msn_ai.core.settings import Settings
from msn_ai.knowledge.memory_store import InMemoryKgStore
from msn_ai.memory.grpc_service import harness_outcome
from msn_ai.memory.store.memory_store import InMemoryMemoryStore
from msn_ai.server_main import RecordingHarness, build_deps, start

SERVICES = ["IntelligenceService", "AgentGraphService", "MemoryService", "ContextService", "KnowledgeService",
            "AttributionService", "EvaluationService"]


class _FakeHarness:
    def __init__(self, fail_first: int = 0) -> None:
        self.fail_first = fail_first
        self.calls = 0

    def start_task(self, req: Any) -> Any:
        return hpb.TaskSession(session_id="hs_1", task_id=req.contract.task_id)

    def resume(self, req: Any) -> Any:
        return hpb.TaskSession(session_id=req.session.session_id)

    def await_outcome(self, ref: Any) -> Any:
        self.calls += 1
        if self.calls <= self.fail_first:
            class Unavailable(grpc.RpcError):
                def code(self) -> grpc.StatusCode:
                    return grpc.StatusCode.UNAVAILABLE

                def details(self) -> str:
                    return "runner restarting"
            raise Unavailable()
        return hpb.TaskOutcome(session_id=ref.session_id, outcome=hpb.OUTCOME_READY_FOR_VERIFICATION,
                               evidence_ids=["ev_1", "ev_2"])


@pytest.fixture()
def deps(monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setenv("MSN_AUTH_DEV_TOKENS", "tok=acme:ann:admin|approver,tokb=globex:gus:viewer")
    monkeypatch.setenv("MSN_EMBEDDING_MODE", "hashing")
    s = Settings(llm_mode="fake")
    return build_deps(s, kg_store=InMemoryKgStore(), memory_store=InMemoryMemoryStore(), harness=_FakeHarness(),
                      checkpointer=InMemorySaver())


def test_one_server_mounts_every_service_and_http(deps: Any) -> None:
    run = start(deps.settings, deps=deps, grpc_port=0, http_port=0)
    try:
        assert run.port > 0 and run.http_port > 0
        with grpc.insecure_channel(f"localhost:{run.port}") as ch:
            hs = health_pb2_grpc.HealthStub(ch)
            for svc in SERVICES:
                r = hs.Check(health_pb2.HealthCheckRequest(service=f"msn.ai.v1.{svc}"), timeout=5)
                assert r.status == health_pb2.HealthCheckResponse.SERVING, svc
        base = f"http://127.0.0.1:{run.http_port}"
        for _ in range(50):
            try:
                if httpx.get(f"{base}/healthz", timeout=1).status_code == 200:
                    break
            except httpx.HTTPError:
                time.sleep(0.1)
        assert httpx.get(f"{base}/v1/memory").status_code == 401
        r = httpx.get(f"{base}/v1/memory", headers={"authorization": "Bearer tok"})
        assert r.status_code == 200 and r.json() == {"items": [], "nextCursor": None}
        assert httpx.get(f"{base}/v1/skills", headers={"authorization": "Bearer tok"}).status_code == 200
        assert httpx.post(f"{base}/v1/memory:forget", json={"ids": ["m1"]},
                          headers={"authorization": "Bearer tokb"}).status_code == 403
    finally:
        run.stop(1)


def test_recording_harness_retries_lost_runner_and_records_execution(deps: Any) -> None:
    inner = _FakeHarness(fail_first=2)
    rh = RecordingHarness(inner, deps.knowledge.service, retry_window_s=10, sleep_s=0.01)
    c = cpb.TaskContract(task_id="t_9", work_item_id="wi_9", goal="Implement it",
                         scope=cpb.TenantScope(tenant_id="acme", project_id="p1"))
    s = rh.start_task(hpb.StartTaskRequest(contract=c, idempotency_key="k", fencing_token=1))
    out = rh.await_outcome(hpb.SessionRef(tenant_id="acme", session_id=s.session_id))
    assert out.outcome == hpb.OUTCOME_READY_FOR_VERIFICATION and inner.calls == 3
    kg = deps.knowledge.service.kg
    task = kg.find_by_key("acme", "task", "task:t_9")
    assert task is not None
    hits = kg.neighborhood("acme", [task.node_id], None, "out", 2)
    keys = {h.node.identity_key for h in hits}
    assert {"agent_run:hs_1", "evidence:ev_1", "evidence:ev_2"} <= keys, keys


def test_harness_outcomes_map_to_episode_outcomes() -> None:
    assert harness_outcome("ready_for_verification") == "success"
    assert harness_outcome("OUTCOME_READY_FOR_VERIFICATION") == "success"
    for o in ("escalated", "failed", "refused", "cancelled", ""):
        assert harness_outcome(o) == "failure"


def test_entrypoint_module_importable() -> None:
    import importlib

    assert importlib.util.find_spec("msn_ai.__main__") is not None
    assert os.path.exists(os.path.join(os.path.dirname(__import__("msn_ai").__file__), "__main__.py"))


def test_memory_manager_scans_through_the_guard_with_local_fallback(deps: Any) -> None:
    from msn_ai.memory.governance.scanners import GuardScanner, PythonScanner
    from msn_ai.server_main import memory_scanner

    assert isinstance(deps.memory_manager.scanner, GuardScanner)  # MSN_GUARD_ADDR has a default
    assert isinstance(memory_scanner(Settings(llm_mode="fake", guard_addr="")), PythonScanner)
    unreachable = memory_scanner(Settings(llm_mode="fake", guard_addr="127.0.0.1:1"))
    assert unreachable.scan_text("key AKIAABCDEFGHIJKLMNOP") and unreachable.fallbacks == 1  # never unscanned
