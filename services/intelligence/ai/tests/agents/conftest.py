"""Fake HarnessService (real in-process gRPC server, ephemeral port) + an orchestrator driver that plays the Go
orchestrator's side of the interrupt protocol (services/control-plane/orchestrator/README.md): grants leases with globally
increasing fencing tokens, returns verdicts and answers."""
from __future__ import annotations

import threading
import time
from collections.abc import Iterator
from concurrent import futures
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any

import grpc
import pytest
from langgraph.checkpoint.memory import InMemorySaver
from msn.ai.v1 import ai_pb2_grpc
from msn.harness.v1 import harness_pb2 as hpb
from msn.harness.v1 import harness_pb2_grpc as hgrpc
from msn_ai import agents
from msn_ai.agents import FeatureGraphRunner, GraphDeps, RunView
from msn_ai.agents.harness import GrpcHarness
from msn_ai.decision import default_plane

READY = hpb.OUTCOME_READY_FOR_VERIFICATION


@dataclass
class FakeHarness(hgrpc.HarnessServiceServicer):
    # task_id → outcomes per attempt (1-based list index); default READY
    script: dict[str, list[int]] = field(default_factory=dict)
    crash_once: set[str] = field(default_factory=set)  # AwaitOutcome fails with INTERNAL once (graph process failure)
    unavailable_once: set[str] = field(default_factory=set)  # AwaitOutcome fails with UNAVAILABLE once (harness restart)
    delay: float = 0.0
    heads: dict[str, str] = field(default_factory=dict)  # task → head_commit reported when READY (SCM chaining)
    outputs: dict[str, list[str]] = field(default_factory=dict)  # task → output_json per attempt (last one repeats)
    starts: list[hpb.StartTaskRequest] = field(default_factory=list)
    resumes: list[hpb.ResumeRequest] = field(default_factory=list)
    sessions: dict[str, tuple[str, int]] = field(default_factory=dict)  # session → (plan task, attempt)
    inflight: int = 0
    max_inflight: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock)

    def StartTask(self, request: hpb.StartTaskRequest, context: Any) -> hpb.TaskSession:  # noqa: N802
        with self.lock:
            self.starts.append(request)
            sid = f"s-{request.idempotency_key}"
            _, task, attempt = request.idempotency_key.rsplit(":", 2)
            self.sessions.setdefault(sid, (task, int(attempt)))
        return hpb.TaskSession(session_id=sid, task_id=request.contract.task_id, state="running",
                               fencing_token=request.fencing_token)

    def Resume(self, request: hpb.ResumeRequest, context: Any) -> hpb.TaskSession:  # noqa: N802
        with self.lock:
            self.resumes.append(request)
            task, _ = self.sessions[request.session.session_id]
            sid = request.session.session_id + "-r"
            self.sessions[sid] = (task, 0)  # attempt 0 ⇒ resumed session finishes READY
        return hpb.TaskSession(session_id=sid, task_id=task, state="running", fencing_token=request.fencing_token)

    def AwaitOutcome(self, request: hpb.SessionRef, context: Any) -> hpb.TaskOutcome:  # noqa: N802
        task, attempt = self.sessions[request.session_id]
        with self.lock:
            crash = task in self.crash_once
            self.crash_once.discard(task)
            down = task in self.unavailable_once
            self.unavailable_once.discard(task)
            self.inflight += 1
            self.max_inflight = max(self.max_inflight, self.inflight)
        try:
            if self.delay:
                time.sleep(self.delay)
            if crash:
                context.abort(grpc.StatusCode.INTERNAL, "graph worker crashed")
            if down:
                context.abort(grpc.StatusCode.UNAVAILABLE, "harness restarted")
            outcomes = self.script.get(task, [])
            outcome = outcomes[attempt - 1] if 0 < attempt <= len(outcomes) else READY
            outs = self.outputs.get(task, [])
            output = outs[min(attempt, len(outs)) - 1] if outs and outcome == READY else ""
            return hpb.TaskOutcome(session_id=request.session_id, outcome=outcome, reason=f"scripted {task}",
                                   evidence_ids=[f"ev-{task}-{attempt}"], checkpoint_id=f"cp-{task}",
                                   head_commit=self.heads.get(task, "") if outcome == READY else "",
                                   inbox_item_id=f"inbox-{task}" if outcome == hpb.OUTCOME_ESCALATED else "",
                                   output_json=output)
        finally:
            with self.lock:
                self.inflight -= 1

    def started(self, task_id: str) -> list[hpb.StartTaskRequest]:
        return [s for s in self.starts if s.idempotency_key.rsplit(":", 2)[1] == task_id]

    def distinct_attempts(self, task_id: str) -> set[str]:
        return {s.idempotency_key for s in self.started(task_id)}


@dataclass
class Orchestrator:
    """Plays the orchestrator: answers every interrupt of a run until it stops being `interrupted`."""

    runner: FeatureGraphRunner
    tenant: str
    verdicts: dict[str, list[dict[str, Any]]] = field(default_factory=dict)  # task → verdicts in order
    answers: dict[str, list[str]] = field(default_factory=dict)
    deny_once: set[str] = field(default_factory=set)
    next_token: int = 100
    granted: dict[str, list[int]] = field(default_factory=dict)
    inputs: list[dict[str, Any]] = field(default_factory=list)

    def step_input(self, view: RunView) -> dict[str, Any]:
        inp: dict[str, Any] = {}
        for n in view.nodes:
            if n.status == "lease_requested":
                if n.task_id in self.deny_once:
                    self.deny_once.discard(n.task_id)
                    inp.setdefault("denied", {})[n.task_id] = "ownership overlap"
                    continue
                self.next_token += 1
                self.granted.setdefault(n.task_id, []).append(self.next_token)
                inp.setdefault("leases", {})[n.task_id] = {"task_id": f"p-{n.task_id}",
                                                           "fencing_token": self.next_token, "expires_at": "2099"}
            elif n.status == "awaiting_verification":
                queue = self.verdicts.get(n.task_id) or []
                v = queue.pop(0) if queue else {"verdict": "passed", "gate_summary_hash": f"gs-{n.task_id}"}
                inp.setdefault("verdicts", {})[n.task_id] = v
            elif n.status == "needs_input":
                queue = self.answers.get(n.task_id) or []
                inp.setdefault("answers", {})[n.task_id] = {"answer": queue.pop(0) if queue else "go ahead",
                                                            "by": "user:lead", "inbox_item_id": f"ib-{n.task_id}"}
        return inp

    def drive(self, view: RunView, max_steps: int = 60) -> RunView:
        for _ in range(max_steps):
            if view.status != "interrupted":
                return view
            inp = self.step_input(view)
            self.inputs.append(inp)
            view = self.runner.resume(self.tenant, view.thread_id, inp)
        raise AssertionError(f"run did not settle: {view}")


@dataclass
class Env:
    harness: FakeHarness
    channel: grpc.Channel
    checkpointer: Any

    def runner(self) -> FeatureGraphRunner:
        """A fresh runner = a fresh 'process' sharing only the checkpointer (and the remote harness)."""
        return FeatureGraphRunner(deps=GraphDeps(harness=GrpcHarness(self.channel), plane=default_plane()),
                                  checkpointer=self.checkpointer)

    def ai_stub(self, wait: bool = True) -> tuple[ai_pb2_grpc.AgentGraphServiceStub, grpc.Server, grpc.Channel]:
        server = grpc.server(futures.ThreadPoolExecutor(max_workers=8))
        names = agents.register(server, SimpleNamespace(graph_runner=self.runner(), graph_wait=wait))
        assert names == ["msn.ai.v1.AgentGraphService"]
        port = server.add_insecure_port("127.0.0.1:0")
        server.start()
        ch = grpc.insecure_channel(f"127.0.0.1:{port}")
        return ai_pb2_grpc.AgentGraphServiceStub(ch), server, ch


@pytest.fixture
def env() -> Iterator[Env]:
    harness = FakeHarness()
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=16))
    hgrpc.add_HarnessServiceServicer_to_server(harness, server)
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    yield Env(harness, ch, InMemorySaver())
    ch.close()
    server.stop(None)
