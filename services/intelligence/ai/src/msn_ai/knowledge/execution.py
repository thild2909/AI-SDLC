"""Execution recorder: writes what agents DID into the evidence graph and anchors it to what the system IS
(ARTEX-style two-graph architecture, re-implemented; docs/03 §13.3).

Knowledge (engineering) graph answers "what does the system have?"  — requirement (one per approved AC), API, module …
Execution (evidence) graph answers "what did the agents do, why, and with what result?" — work_item → task → agent_run
→ evidence / code_change / failure, plus verifier verdicts.
Anchors connect the two: task ─implements│tests│references→ requirement, so `traceability(requirement)` walks
requirement → tasks → agent runs → evidence, commits and failures.

Rules:
- Engineering facts come from authoritative sources only: requirement nodes are created from the APPROVED spec carried
  by the task contract (never from agent claims); containment stays code-index-only (KnowledgeGraph enforces it).
- States follow the closed state machines: an agent run ends `succeeded` only when the harness says READY_FOR_VERIFICATION;
  a requirement becomes `satisfied` only when an independent VERIFIER task gets a `passed` gate verdict.
- Recording is idempotent (identity upserts) and best effort: callers log and continue on failure.
"""
from __future__ import annotations

import logging
from collections.abc import Sequence
from typing import Any

from msn_ai.core.vocabulary import ROLE_FROM_PB, AgentRole

from .vocabulary import AnchorRelation

log = logging.getLogger(__name__)

#: How a task of each role relates to the requirements it is contracted for.
ROLE_ANCHOR: dict[AgentRole, AnchorRelation] = {
    AgentRole.DEVELOPER: AnchorRelation.IMPLEMENTS,
    AgentRole.QA: AnchorRelation.TESTS,
    AgentRole.VERIFIER: AnchorRelation.TESTS,
}

#: harness Outcome name → agent_run terminal state (absent = still running, e.g. PAUSED / ESCALATED)
OUTCOME_RUN_STATE: dict[str, str] = {
    "OUTCOME_READY_FOR_VERIFICATION": "succeeded", "OUTCOME_FAILED": "failed", "OUTCOME_REFUSED": "failed",
    "OUTCOME_CANCELLED": "cancelled",
}


def _ref(kind: str, r: str) -> dict[str, Any]:
    return {"kind": kind, "identity": {"ref": r}}


class ExecutionRecorder:
    def __init__(self, knowledge: Any) -> None:
        self.k = knowledge  # msn_ai.knowledge.service.KnowledgeService

    # ------------------------------------------------------------------ harness outcome
    def record_outcome(self, tenant_id: str, contract: Any, session_id: str, outcome: Any) -> dict[str, int]:
        from msn.harness.v1 import harness_pb2 as hpb

        task, wi = contract.task_id, contract.work_item_id
        project = contract.scope.project_id or None
        role = ROLE_FROM_PB.get(contract.role)
        outcome_name = hpb.Outcome.Name(outcome.outcome)
        run_state = OUTCOME_RUN_STATE.get(outcome_name)
        run = {**_ref("agent_run", session_id), "props": {"outcome": outcome_name, "task_id": task,
                                                          "role": role.value if role else "",
                                                          "reason": (outcome.reason or "")[:500]}}
        if run_state:
            run["state"] = run_state
        nodes: list[dict[str, Any]] = [
            {**_ref("task", task), "props": {"title": contract.goal.split("\n", 1)[0][:200], "work_item_id": wi,
                                              "role": role.value if role else ""}},
            run,
        ]
        edges: list[dict[str, Any]] = [{"from": _ref("task", task), "to": _ref("agent_run", session_id), "rel": "SPAWNS"}]
        if wi:
            nodes.append(_ref("work_item", wi))
            edges.append({"from": _ref("work_item", wi), "to": _ref("task", task), "rel": "SPAWNS"})
        if contract.spec_id:
            spec = {"kind": "spec", "identity": {"specId": contract.spec_id, "version": contract.spec_version}}
            nodes.append(spec)
            edges.append({"from": _ref("task", task), "to": spec, "rel": "DERIVED_FROM"})
        for eid in outcome.evidence_ids:
            nodes.append(_ref("evidence", eid))
            edges.append({"from": _ref("agent_run", session_id), "to": _ref("evidence", eid), "rel": "YIELDS"})
        if outcome.head_commit and contract.repo_ref:
            change = {"kind": "code_change", "identity": {"repo": contract.repo_ref, "sha": outcome.head_commit},
                      "props": {"diff_ref": outcome.diff_ref, "task_id": task}}
            nodes.append(change)
            edges.append({"from": _ref("agent_run", session_id), "to": {k: change[k] for k in ("kind", "identity")},
                          "rel": "YIELDS"})
        if run_state == "failed":
            fail = {**_ref("failure", f"run:{session_id}"), "props": {"outcome": outcome_name,
                                                                       "reason": (outcome.reason or "")[:500]}}
            nodes.append(fail)
            edges.append({"from": _ref("agent_run", session_id), "to": _ref("failure", f"run:{session_id}"),
                          "rel": "CAUSED"})
        anchors = self._requirement_anchors(tenant_id, project, contract, role)
        counts: dict[str, int] = self.k.record_execution(tenant_id, {"project_id": project, "nodes": nodes,
                                                                    "edges": edges, "anchors": anchors})
        return counts

    def _requirement_anchors(self, tenant_id: str, project: str | None, contract: Any,
                             role: AgentRole | None) -> list[dict[str, Any]]:
        if not contract.spec_id or not contract.acceptance:
            return []
        reqs = self.k.record_requirements(tenant_id, project, contract.spec_id,
                                          [{"ac_id": a.ac_id, "statement": a.statement} for a in contract.acceptance])
        rel = ROLE_ANCHOR.get(role, AnchorRelation.REFERENCES) if role else AnchorRelation.REFERENCES
        return [{"evidence": _ref("task", contract.task_id),
                 "knowledge": {"kind": "requirement", "identity_key": r.identity_key}, "relation": rel.value}
                for r in reqs]

    # ------------------------------------------------------------------ orchestrator verdict (gate evaluation)
    def record_verdict(self, tenant_id: str, *, project_id: str | None, task_id: str, role: AgentRole | None,
                       session_id: str, attempt: int, verdict: str, spec_id: str = "",
                       acceptance_refs: Sequence[str] = (), failures: Sequence[str] = (),
                       gate_summary_hash: str = "") -> dict[str, int]:
        """A gate verdict on one attempt: an evidence node (+ a failure node for needs_fix/rejected). A VERIFIER
        task that passes moves its requirements to `satisfied` (independent verification, not the builder's claim)."""
        vid = f"verdict:{task_id}:{attempt}"
        nodes: list[dict[str, Any]] = [
            {**_ref("evidence", vid), "props": {"type": "gate_verdict", "verdict": verdict, "task_id": task_id,
                                                 "attempt": attempt, "gate_summary_hash": gate_summary_hash}}]
        src = _ref("agent_run", session_id) if session_id else _ref("task", task_id)
        nodes.append(src)
        edges: list[dict[str, Any]] = [{"from": src, "to": _ref("evidence", vid), "rel": "YIELDS"}]
        if verdict != "passed":
            fid = f"verdict:{task_id}:{attempt}"
            nodes.append({**_ref("failure", fid), "props": {"verdict": verdict, "failures": list(failures)[:20]}})
            edges.append({"from": src, "to": _ref("failure", fid), "rel": "CAUSED"})
        counts: dict[str, int] = self.k.record_execution(tenant_id, {"project_id": project_id, "nodes": nodes,
                                                                    "edges": edges})
        if verdict == "passed" and role is AgentRole.VERIFIER and spec_id:
            for ac in acceptance_refs:
                n = self.k.kg.resolve(tenant_id, "requirement", {"specId": spec_id, "acId": ac})
                if n is not None and n.state == "approved":
                    self.k.kg.transition(tenant_id, n.node_id, "satisfied")
                    counts["satisfied"] = counts.get("satisfied", 0) + 1
        return counts
