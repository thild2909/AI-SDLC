"""FeatureGraphRunner: start / inspect / resume LangGraph threads over a checkpointer.

thread_id = "<work_item_id>:<plan_hash[:16]>" — the same plan for the same work item always maps to the same
thread, so a re-sent RunFeatureGraph resumes instead of duplicating work. The plan is stored in the graph state,
so any process can rebuild the graph from the checkpoint after a crash (no in-memory registry needed).
Checkpointers: PostgresSaver (schema `langgraph`, db/postgres/migrations/0012) in prod, InMemorySaver in tests.

GraphRun.status (orchestrator protocol): running | interrupted | completed | failed | cancelled. A run that crashed
mid-superstep is reported `failed` (interrupt_reason "error: ..."); RunFeatureGraph for the same work item resumes it
from the last checkpoint without re-running completed nodes.
"""
from __future__ import annotations

import logging
import os
import threading
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.graph.state import CompiledStateGraph
from langgraph.types import Command

from msn_ai.product.models import AcceptanceCriterion, WorkPlan

from .graph import (
    CANCELLED,
    NEEDS_INPUT,
    PENDING,
    RUNNING,
    FeatureState,
    GraphDeps,
    addresses,
    build_feature_graph,
    recursion_limit,
    run_status,
    team_review_outcome,
)

log = logging.getLogger(__name__)
LANGGRAPH_SCHEMA = "langgraph"


class GraphRunError(Exception):
    def __init__(self, code: str, message: str) -> None:  # code: not_found | permission_denied | bad_input
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class NodeView:
    task_id: str
    status: str
    outcome: str = ""  # harness Outcome name, or the question for needs_input
    evidence_ids: tuple[str, ...] = ()
    session_id: str = ""
    # needs_input only: the Inbox item the harness already opened (escalation / in-session approval) and the input kind
    # (approval | escalation) — the orchestrator waits on that item instead of asking a second question
    inbox_item_id: str = ""
    input_kind: str = ""
    # the task's sealed result in the work item's integration repository (refs/heads/task/<task>)
    head_commit: str = ""
    diff_ref: str = ""


@dataclass(frozen=True)
class RunView:
    thread_id: str
    status: str
    nodes: tuple[NodeView, ...] = ()
    interrupt_reason: str = ""
    interrupts: tuple[dict[str, Any], ...] = ()
    error: str = ""

    def node(self, task_id: str) -> NodeView:
        return next(n for n in self.nodes if n.task_id == task_id)


@dataclass(frozen=True)
class RunRequest:
    tenant_id: str
    work_item_id: str
    plan: WorkPlan
    project_id: str = ""
    principal: str = ""
    spec_id: str = ""
    spec_version: int = 0
    acceptance: tuple[AcceptanceCriterion, ...] = ()
    repo_ref: str = ""
    base_commit: str = ""


def thread_id_for(work_item_id: str, plan: WorkPlan) -> str:
    return f"{work_item_id}:{(plan.plan_hash or plan.compute_hash())[:16]}"


@dataclass
class FeatureGraphRunner:
    deps: GraphDeps
    checkpointer: BaseCheckpointSaver[Any]
    max_workers: int = 8
    _active: dict[str, Future[Any]] = field(default_factory=dict)
    _errors: dict[str, str] = field(default_factory=dict)
    _owners: dict[str, str] = field(default_factory=dict)  # thread → tenant (in-process, for not-yet-checkpointed runs)
    _running: dict[str, set[str]] = field(default_factory=dict)  # thread → tasks inside StartTask/AwaitOutcome
    _lock: threading.Lock = field(default_factory=threading.Lock)
    _pool: ThreadPoolExecutor | None = None

    def __post_init__(self) -> None:
        self.deps.on_running = self._mark_running

    def _mark_running(self, thread_id: str, task_id: str, running: bool) -> None:
        with self._lock:
            tasks = self._running.setdefault(thread_id, set())
            (tasks.add if running else tasks.discard)(task_id)

    # ---------------------------------------------------------------- helpers
    def _config(self, thread_id: str, plan: WorkPlan | None = None) -> RunnableConfig:
        cfg: RunnableConfig = {"configurable": {"thread_id": thread_id}}
        if plan is not None:
            cfg["recursion_limit"] = recursion_limit(plan)
        return cfg

    def _compile(self, plan: WorkPlan) -> CompiledStateGraph[FeatureState, Any, Any, Any]:
        return build_feature_graph(plan, self.deps).compile(checkpointer=self.checkpointer)

    def _stored(self, thread_id: str) -> dict[str, Any] | None:
        tup = self.checkpointer.get_tuple(self._config(thread_id))
        if tup is None:
            return None
        values: dict[str, Any] = dict(tup.checkpoint.get("channel_values", {}))
        return values

    def _load(self, tenant_id: str, thread_id: str) -> tuple[WorkPlan, CompiledStateGraph[FeatureState, Any, Any, Any]]:
        values = self._stored(thread_id)
        if not values or "plan" not in values:
            raise GraphRunError("not_found", f"graph run {thread_id} not found")
        if values.get("tenant_id") != tenant_id:  # checkpoint tables are not RLS-scoped: enforce tenancy here
            raise GraphRunError("not_found", f"graph run {thread_id} not found")
        plan = WorkPlan.model_validate(values["plan"])
        return plan, self._compile(plan)

    def _executor(self) -> ThreadPoolExecutor:
        if self._pool is None:
            self._pool = ThreadPoolExecutor(max_workers=self.max_workers, thread_name_prefix="feature-graph")
        return self._pool

    def _is_active(self, thread_id: str) -> bool:
        with self._lock:
            return thread_id in self._active

    def _invoke(self, graph: CompiledStateGraph[FeatureState, Any, Any, Any], inp: Any, thread_id: str,
                plan: WorkPlan, wait: bool) -> None:
        def go() -> None:
            try:
                graph.invoke(inp, self._config(thread_id, plan))
                self._errors.pop(thread_id, None)
            except Exception as exc:
                log.exception("feature graph %s failed", thread_id)
                self._errors[thread_id] = f"{type(exc).__name__}: {exc}"  # reported as failed; resumable
            finally:
                with self._lock:
                    self._active.pop(thread_id, None)
                    self._running.pop(thread_id, None)

        with self._lock:
            if thread_id in self._active:
                return
            if wait:
                self._active[thread_id] = Future()
            else:
                self._active[thread_id] = self._executor().submit(go)
                return
        go()

    # ---------------------------------------------------------------- API
    def start(self, req: RunRequest, wait: bool = True) -> RunView:
        plan = req.plan if req.plan.plan_hash else req.plan.sealed()
        thread_id = thread_id_for(req.work_item_id, plan)
        existing = self._stored(thread_id)
        if existing is not None:
            if existing.get("tenant_id") != req.tenant_id:
                raise GraphRunError("permission_denied", f"thread {thread_id} belongs to another tenant")
            _, graph = self._load(req.tenant_id, thread_id)
            snap = graph.get_state(self._config(thread_id))
            crashed = bool(snap.next) and not snap.interrupts and existing.get("status") != CANCELLED
            if crashed and not self._is_active(thread_id):  # resume from the last checkpoint
                self._invoke(graph, None, thread_id, plan, wait)
            return self.get(req.tenant_id, thread_id)
        state: FeatureState = {
            "tenant_id": req.tenant_id, "project_id": req.project_id, "principal": req.principal,
            "work_item_id": req.work_item_id, "thread_id": thread_id, "spec_id": req.spec_id,
            "spec_version": req.spec_version, "repo_ref": req.repo_ref, "base_commit": req.base_commit,
            "tier": plan.risk_tier.value, "plan": plan.model_dump(mode="json"),
            "acceptance": [a.model_dump(mode="json") for a in req.acceptance], "nodes": {}, "status": "running",
        }
        with self._lock:
            self._owners[thread_id] = req.tenant_id
        self._invoke(self._compile(plan), state, thread_id, plan, wait)
        return self.get(req.tenant_id, thread_id)

    def get(self, tenant_id: str, thread_id: str) -> RunView:
        with self._lock:
            starting = thread_id in self._active and self._owners.get(thread_id) == tenant_id
            running_tasks = set(self._running.get(thread_id, set()))
        if starting and self._stored(thread_id) is None:  # background run submitted, first checkpoint not written
            return RunView(thread_id=thread_id, status="running")
        plan, graph = self._load(tenant_id, thread_id)
        snap = graph.get_state(self._config(thread_id))
        values: FeatureState = snap.values  # type: ignore[assignment]
        recs: dict[str, Any] = values.get("nodes", {})
        nodes: list[NodeView] = []
        for t in plan.tasks:
            r: dict[str, Any] = recs.get(t.id, {})
            st = RUNNING if t.id in running_tasks else r.get("status", PENDING)
            if st == CANCELLED:
                st = PENDING  # node never completed; the run itself reports `cancelled`
            needs_input = st == NEEDS_INPUT
            nodes.append(NodeView(task_id=t.id, status=st,
                                  outcome=(r.get("question", "") if needs_input
                                           else team_review_outcome(r) or r.get("outcome", "")),
                                  evidence_ids=tuple(r.get("evidence_ids", [])), session_id=r.get("session_id", ""),
                                  inbox_item_id=str(r.get("inbox_item_id") or "") if needs_input else "",
                                  input_kind=str(r.get("input_kind") or "") if needs_input else "",
                                  head_commit=str(r.get("head_commit") or ""), diff_ref=str(r.get("diff_ref") or "")))
        interrupts = tuple({"id": i.id, **(i.value if isinstance(i.value, dict) else {"value": i.value})}
                           for i in snap.interrupts)
        error = self._errors.get(thread_id, "")
        if values.get("status") == CANCELLED:
            status = "cancelled"
        elif self._is_active(thread_id):
            status = "running"
        elif interrupts:
            status = "interrupted"
        elif not snap.next:
            status = values.get("status") or run_status(values, plan)
        else:
            status = "failed"  # crashed mid-run; RunFeatureGraph resumes it
            error = error or "graph run stopped before completion (process restart?)"
        reason = "; ".join(f"{i.get('task_id')}: {i.get('kind')}" + (f" — {i['question']}" if i.get("question") else "")
                           for i in interrupts)
        if status == "failed" and not interrupts:
            failed = [n for n in nodes if n.status == "failed"]
            reason = f"error: {error}" if error else "; ".join(f"{n.task_id}: failed ({n.outcome})" for n in failed)
        return RunView(thread_id=thread_id, status=status, nodes=tuple(nodes), interrupt_reason=reason,
                       interrupts=interrupts, error=error)

    def resume(self, tenant_id: str, thread_id: str, inp: dict[str, Any], wait: bool = True) -> RunView:
        """Apply the orchestrator's input: {leases, denied, verdicts, answers, revoked, command}. Each pending interrupt
        addressed by the input is resumed with the whole input (the node picks its own part); others stay pending."""
        plan, graph = self._load(tenant_id, thread_id)
        if self._is_active(thread_id):
            raise GraphRunError("bad_input", f"graph run {thread_id} is running; resume only when interrupted")
        cfg = self._config(thread_id)
        snap = graph.get_state(cfg)
        if inp.get("command") == "cancel" and not snap.interrupts:
            graph.update_state(cfg, {"status": CANCELLED})
            return self.get(tenant_id, thread_id)
        if not snap.interrupts:
            raise GraphRunError("bad_input", f"graph run {thread_id} is not waiting for input")
        resume_map: dict[str, Any] = {}
        for i in snap.interrupts:
            v: dict[str, Any] = i.value if isinstance(i.value, dict) else {}
            if addresses(str(v.get("task_id", "")), str(v.get("kind", "")), inp):
                resume_map[i.id] = inp
        if not resume_map:
            pending = ", ".join(f"{(i.value or {}).get('task_id')}={(i.value or {}).get('kind')}"
                                for i in snap.interrupts if isinstance(i.value, dict))
            raise GraphRunError("bad_input", f"input does not address any pending interrupt ({pending})")
        self._invoke(graph, Command(resume=resume_map), thread_id, plan, wait)  # cancel ⇒ finalize says cancelled
        return self.get(tenant_id, thread_id)

    def wait_idle(self, thread_id: str, timeout: float = 30.0) -> None:
        with self._lock:
            fut = self._active.get(thread_id)
        if fut is not None:
            try:
                fut.result(timeout=timeout)
            except Exception:  # noqa: BLE001, S110 - errors are recorded in _errors
                pass


# ------------------------------------------------------------------ Postgres checkpointer
def postgres_checkpointer(database_url: str, setup: bool = True, max_size: int = 10) -> BaseCheckpointSaver[Any]:
    """PostgresSaver on a pool whose sessions use schema `langgraph` as role aeip_app (db/postgres/migrations/0012).

    LangGraph creates/migrates its own tables via `.setup()`; they live only in schema `langgraph`.
    """
    from langgraph.checkpoint.postgres import PostgresSaver
    from psycopg.rows import dict_row
    from psycopg_pool import ConnectionPool

    from msn_ai.core.db import connect_kwargs

    pool: ConnectionPool[Any] = ConnectionPool(
        database_url, min_size=1, max_size=max_size, open=True,
        kwargs={"autocommit": True, "prepare_threshold": 0, "row_factory": dict_row,
                "options": f"-c search_path={LANGGRAPH_SCHEMA} -c role=aeip_app", **connect_kwargs(database_url)},
        timeout=float(os.environ.get("MSN_DB_POOL_TIMEOUT_S", "10")),
    )
    saver = PostgresSaver(pool)
    if setup:
        saver.setup()
    return saver
