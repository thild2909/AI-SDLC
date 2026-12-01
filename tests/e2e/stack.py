"""Clients + drivers for the E2E suite against the local dev stack (scripts/devstack.py).

Everything goes over the real surfaces: platform REST (:8080) for humans, gRPC for internal reads (orchestrator
Describe, platform EvidenceService/EventService/PolicyService decisions via REST, AI KnowledgeService), HTTP for the
AI admin API (:8090). Nothing reaches into a service's process.
"""
from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import grpc
from google.protobuf import json_format

PLATFORM = os.environ.get("MSN_E2E_PLATFORM_URL", "http://localhost:8080")
AI_HTTP = os.environ.get("MSN_E2E_AI_URL", "http://localhost:8090")
ORCH = os.environ.get("MSN_E2E_ORCHESTRATOR_ADDR", "localhost:50101")
PLATFORM_GRPC = os.environ.get("MSN_E2E_PLATFORM_GRPC_ADDR", "localhost:50071")
AI_GRPC = os.environ.get("MSN_E2E_AI_GRPC_ADDR", "localhost:50051")
HARNESS_GRPC = os.environ.get("MSN_E2E_HARNESS_ADDR", "localhost:50061")

# dev tokens configured by scripts/devstack.py (MSN_AUTH_DEV_TOKENS)
ACME_ADMIN, ACME_APPROVER, ACME_VIEWER, GLOBEX = "dev-acme", "dev-acme-approver", "dev-acme-viewer", "dev-globex"

TERMINAL = {"done", "cancelled", "rejected", "failed", "expired", "changes_requested", "rolled_back"}


class HttpError(Exception):
    def __init__(self, status: int, body: Any) -> None:
        super().__init__(f"HTTP {status}: {str(body)[:400]}")
        self.status, self.body = status, body


def http(method: str, url: str, token: str | None = None, body: Any = None, timeout: float = 30) -> Any:
    data = None if body is None else json.dumps(body).encode()
    headers = {"content-type": "application/json"}
    if token:
        headers["authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - local stack
            raw = r.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            payload: Any = json.loads(raw)
        except ValueError:
            payload = raw.decode(errors="replace")
        raise HttpError(e.code, payload) from None


def up(url: str) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=2):  # noqa: S310
            return True
    except Exception:  # noqa: BLE001
        return False


@dataclass
class Platform:
    token: str = ACME_ADMIN
    base: str = PLATFORM

    def get(self, path: str, token: str | None = None) -> Any:
        return http("GET", self.base + path, token or self.token)

    def post(self, path: str, body: Any = None, token: str | None = None) -> Any:
        return http("POST", self.base + path, token or self.token, body if body is not None else {})

    def create_project(self, prefix: str, scenario: str = "") -> str:
        pid = f"{prefix}-{uuid.uuid4().hex[:8]}" + (f"-mock-{scenario}" if scenario else "")
        self.post("/v1/projects", {"name": f"E2E {prefix}", "projectId": pid})
        return pid

    def create_work_item(self, project_id: str, tier: str = "T1", title: str = "Add a health endpoint",
                         description: str | None = None, touched: list[str] | None = None) -> dict[str, Any]:
        return self.post("/v1/work-items", {
            "projectId": project_id, "kind": "feature", "title": title, "riskTier": tier,
            "touchedPaths": touched or ["src/health"],
            "description": description or (
                "Ops engineers and the load balancer need a GET /health endpoint in the service API that returns HTTP "
                "200 with JSON {status: ok} so that unhealthy instances are detected and removed. Scope: only the "
                "health route in src/health. Acceptance: GET /health returns 200 with status ok; it responds within "
                "100 ms; it needs no authentication.")})

    def work_item(self, wi: str) -> dict[str, Any]:
        return self.get(f"/v1/work-items/{wi}")

    def inbox(self, token: str | None = None, **q: str) -> list[dict[str, Any]]:
        qs = "&".join(f"{k}={v}" for k, v in q.items())
        return self.get(f"/v1/inbox{'?' + qs if qs else ''}", token)["items"]


ANSWERS = {
    "acceptance": ("Given the service is running, when a client sends GET /health, then it returns HTTP 200 with JSON "
                   "{\"status\":\"ok\"}.\nGiven the service is running, when GET /health is called, then it responds "
                   "within 100 ms."),
    "outcome": "The load balancer detects unhealthy instances so that failed instances are removed automatically.",
    "default": ("Only the GET /health route in src/health changes; no authentication; invalid methods return 405; "
                "users are ops engineers and the load balancer; must stay compatible with the existing API."),
}


def answer_for(text: str) -> str:
    t = text.lower()
    if "acceptance" in t or "observable result" in t:
        return ANSWERS["acceptance"]
    if "outcome" in t:
        return ANSWERS["outcome"]
    return ANSWERS["default"]


class Orchestrator:
    def __init__(self, addr: str = ORCH) -> None:
        from msn.orchestrator.v1 import orchestrator_pb2_grpc as og

        self._ch = grpc.insecure_channel(addr)
        self.stub = og.OrchestratorServiceStub(self._ch)

    def describe(self, tenant: str, wi: str) -> dict[str, Any]:
        from msn.orchestrator.v1 import orchestrator_pb2 as o

        r = self.stub.Describe(o.WorkflowRef(tenant_id=tenant, workflow_id=f"wi-{tenant}-{wi}"), timeout=15)
        d = json_format.MessageToDict(r, preserving_proto_field_name=True)
        return {"phase": d.get("phase"), "status": d.get("status"), **(d.get("detail") or {})}


@dataclass
class Driver:
    """Plays the humans: answers clarification questions and decides approvals until `until(state)` holds."""

    platform: Platform
    orch: Orchestrator
    tenant: str = "acme"
    approver: str = ACME_APPROVER
    approve: Callable[[dict[str, Any]], bool | None] = lambda item: True  # True approve · False reject · None skip
    answer_escalations: str | None = None   # e.g. "retry"
    log: list[str] = field(default_factory=list)
    decided: list[dict[str, Any]] = field(default_factory=list)

    def step(self, wi: str) -> None:
        for item in self.platform.inbox(self.approver, status="open"):
            if item.get("workItemId") != wi:
                continue
            kind, iid = item["kind"], item["inboxItemId"]
            try:
                if kind == "question":
                    q = item.get("question") or item.get("payload") or {}
                    text = q.get("question") or q.get("text") or item.get("title", "")
                    opt = q.get("recommendedOptionId")
                    self.platform.post(f"/v1/inbox/{iid}:decide", {"decision": "answer", "answer": answer_for(text),
                                                                    **({"optionId": opt} if opt else {})}, self.approver)
                    self.log.append(f"answered {iid}: {text[:60]}")
                elif kind == "approval":
                    verdict = self.approve(item)
                    if verdict is None:
                        continue
                    pkg = item.get("package") or {}
                    self.platform.post(f"/v1/inbox/{iid}:decide", {
                        "decision": "approve" if verdict else "reject", "rationale": "e2e decision",
                        "packageHash": pkg.get("packageHash") or (item.get("approval") or {}).get("packageHash")},
                        self.approver)
                    self.decided.append(item)
                    self.log.append(f"{'approved' if verdict else 'rejected'} {iid}: {item.get('title')}")
                elif kind == "escalation" and self.answer_escalations:
                    self.platform.post(f"/v1/inbox/{iid}:decide", {"decision": "resolve",
                                                                    "answer": self.answer_escalations,
                                                                    "optionId": self.answer_escalations}, self.approver)
                    self.log.append(f"resolved escalation {iid} ({self.answer_escalations})")
            except HttpError as e:
                self.log.append(f"decide {iid} failed: {e}")

    def run(self, wi: str, until: Callable[[dict[str, Any]], bool], timeout: float = 600, poll: float = 2.0,
            on_poll: Callable[[dict[str, Any]], None] | None = None) -> dict[str, Any]:
        deadline = time.time() + timeout
        st: dict[str, Any] = {}
        while time.time() < deadline:
            try:
                st = self.orch.describe(self.tenant, wi)
            except grpc.RpcError as e:
                self.log.append(f"describe failed: {e.code()}")
                time.sleep(poll)
                continue
            if until(st):
                return st
            if st.get("status") in TERMINAL and not until(st):
                raise AssertionError(f"workflow ended {st.get('status')} in phase {st.get('phase')}: "
                                     f"{json.dumps(st, default=str)[:1500]}\nlog: {self.log[-15:]}")
            if on_poll:
                on_poll(st)
            self.step(wi)
            time.sleep(poll)
        raise AssertionError(f"timeout; last state {json.dumps(st, default=str)[:2000]}\nlog: {self.log[-20:]}")


def platform_stub(service: str) -> Any:
    from msn.platform.v1 import platform_pb2_grpc as pg

    return getattr(pg, f"{service}Stub")(grpc.insecure_channel(PLATFORM_GRPC))


def ai_stub(service: str) -> Any:
    from msn.ai.v1 import ai_pb2_grpc as ag

    return getattr(ag, f"{service}Stub")(grpc.insecure_channel(AI_GRPC))


def to_dict(msg: Any) -> dict[str, Any]:
    return json_format.MessageToDict(msg, preserving_proto_field_name=True)
