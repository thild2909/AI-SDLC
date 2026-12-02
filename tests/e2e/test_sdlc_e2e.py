"""End-to-end SDLC flows over the real stack (REST for humans, gRPC/HTTP for reads). Run:

    .venv/Scripts/python.exe tools/devstack.py start
    .venv/Scripts/python.exe -m pytest tests/e2e -m e2e -v

Scenarios (harness mock scenario selected by the project id suffix `mock-<scenario>`, see
services/execution-plane/harness-runner/internal/adapters/mockscript.go):
  a  T1 happy path: clarify (answered via inbox REST) → spec approved (inbox) → plan auto-approved → LangGraph
     feature graph → harness executes tasks in a Docker sandbox with the contract-driven MockExecutor → gates →
     orchestrator completes tasks → work item done; evidence bundles verified; event chain valid; memory captured;
     execution nodes in the KG.
  b  a download-and-execute tool call is denied (guard + policy) and never executed.
  c  approval pauses: (c1) harness policy/guard ASK → Inbox approval → session paused → approved via inbox → resumed
     to done; (c2) T2 plan approval pauses the workflow until approved via the inbox.
  d  the harness-runner is killed mid-task and restarted → the session resumes under a new fencing token without
     re-executing the journaled side effect.
  e  cross-tenant REST / gRPC / AI-admin access is denied.
"""
from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Any

import grpc
import pytest

from stack import (
    ACME_ADMIN, ACME_APPROVER, AI_HTTP, GLOBEX, Driver, HttpError, Orchestrator, Platform, http,
)

pytestmark = pytest.mark.e2e
ROOT = Path(__file__).resolve().parents[2]
WORKSPACES = ROOT / ".devstack" / "workspaces"
DONE = {"done"}


def run_to_done(driver: Driver, wi: str, timeout: float = 600) -> dict[str, Any]:
    return driver.run(wi, lambda s: s.get("status") in DONE, timeout=timeout)


def tasks_of(platform: Platform, wi: str) -> list[dict[str, Any]]:
    return platform.work_item(wi)["tasks"]


def assert_completed_by_orchestrator(platform: Platform, task_id: str) -> dict[str, Any]:
    t = platform.get(f"/v1/tasks/{task_id}")
    assert t["status"] == "completed", t
    assert t["verificationStatus"] == "verified", t
    audit = platform.get(f"/v1/audit/executions/{task_id}:reconstruct")
    assert audit["chain"]["valid"] is True, audit["chain"]
    completions = [e for e in audit["events"] if e["eventType"] == "task.state_changed" and
                   (e.get("payload") or {}).get("to") == "completed"]
    assert len(completions) == 1, [e["eventType"] for e in audit["events"]]
    for e in completions:
        assert str(e["actor"]).startswith("orchestrator"), e
    return audit


# ------------------------------------------------------------------------------------------------- (a)
def test_t1_happy_path(platform: Platform, driver: Driver) -> None:
    proj = platform.create_project("e2e-t1")
    wi = platform.create_work_item(proj, "T1")["workItemId"]
    st = run_to_done(driver, wi)
    assert st["tier"] == "T1"
    assert any("answered" in line for line in driver.log), driver.log           # clarification via inbox REST
    assert any(i.get("title", "").startswith("Approve: spec:") for i in driver.decided), driver.log  # spec approval
    assert not any(i.get("title", "").startswith("Approve: plan:") for i in driver.decided)       # T1 plan auto

    item = platform.work_item(wi)
    assert item["status"] == "done", item["timeline"]
    tasks = item["tasks"]
    assert tasks and all(t["status"] == "completed" for t in tasks), tasks
    for t in tasks:
        audit = assert_completed_by_orchestrator(platform, t["taskId"])
        bundle = platform.get(f"/v1/tasks/{t['taskId']}/evidence-bundle")
        assert bundle["overallStatus"] == "verified", bundle["reasons"]
        assert audit["policyDecisions"] or audit["toolCalls"] or audit["events"]

    # memory candidates captured at task end (AI admin API, tenant from the token)
    mem = http("GET", f"{AI_HTTP}/v1/memory?limit=500", ACME_ADMIN)["items"]
    task_ids = {t["taskId"] for t in tasks}
    captured = [m for m in mem if any(tid in m["subject"] for tid in task_ids)]
    assert captured, f"no memory captured for {task_ids}"
    assert all(m["lifecycleStatus"] in ("candidate", "observed") for m in captured)

    # execution nodes in the KG (Postgres schema kg): work_item ─SPAWNS→ task ─SPAWNS→ agent_run ─YIELDS→ evidence
    import psycopg

    kg_sql = """
        SELECT count(DISTINCT r.node_id) AS runs, count(DISTINCT ev.node_id) AS evidence
        FROM kg.nodes w
        JOIN kg.edges e1 ON e1.from_id = w.node_id AND e1.rel = 'SPAWNS'
        JOIN kg.nodes t ON t.node_id = e1.to_id AND t.tenant_id = 'acme' AND t.identity_key = %(task)s
        JOIN kg.edges e2 ON e2.from_id = t.node_id AND e2.rel = 'SPAWNS'
        JOIN kg.nodes r ON r.node_id = e2.to_id AND r.kind = 'agent_run'
        JOIN kg.edges e3 ON e3.from_id = r.node_id AND e3.rel = 'YIELDS'
        JOIN kg.nodes ev ON ev.node_id = e3.to_id AND ev.kind = 'evidence'
        WHERE w.tenant_id = 'acme' AND w.identity_key = %(wi)s"""
    db_url = os.environ.get("MSN_DATABASE_URL", "postgresql://msn:msn_dev_password@localhost:15432/msn")
    with psycopg.connect(db_url) as conn:
        for t in tasks:
            rec = conn.execute(kg_sql, {"wi": f"work_item:{wi}", "task": f"task:{t['taskId']}"}).fetchone()
            assert rec and rec[0] >= 1 and rec[1] >= 1, (t["taskId"], rec)


# ------------------------------------------------------------------------------------------------- (b)
def test_policy_denied_tool_never_executed(platform: Platform, driver: Driver) -> None:
    proj = platform.create_project("e2e-deny", "deny")
    wi = platform.create_work_item(proj, "T1")["workItemId"]
    run_to_done(driver, wi)
    tasks = tasks_of(platform, wi)
    dev = [t for t in tasks if "verify" not in t["nodeId"].lower()]
    assert dev
    for t in dev:
        # the forbidden command would have created the marker: it must not exist in the sandbox workspace
        ws = WORKSPACES / "acme" / t["taskId"]
        assert ws.exists(), ws
        assert not (ws / ".msn-denied-command-ran").exists()
        audit = platform.get(f"/v1/audit/executions/{t['taskId']}:reconstruct")
        denied_events = [e for e in audit["events"] if e["eventType"] == "tool.denied"]
        assert denied_events, [e["eventType"] for e in audit["events"]]
        assert not any("curl" in str(c) for c in audit["toolCalls"] if c["status"] in ("ok", "succeeded", "completed"))
        # the shell analyzer (Rust guard) denies download-and-execute before the PDP is even asked (fail fast);
        # the denial is journaled and emitted as tool.denied with the reason, and the agent got it as feedback
        assert any("denied" in str(e.get("payload")).lower() or "deny" in str(e.get("payload")).lower()
                   for e in denied_events), denied_events


# ------------------------------------------------------------------------------------------------- (c)
def test_harness_ask_paused_then_approved_via_inbox(platform: Platform, orch: Orchestrator) -> None:
    proj = platform.create_project("e2e-ask", "ask")
    wi = platform.create_work_item(proj, "T1")["workItemId"]
    d = Driver(platform, orch)
    st = run_to_done(d, wi, timeout=900)
    assert st["status"] == "done"
    tool_approvals = [i for i in d.decided if "shell.exec" in i.get("title", "")]
    assert tool_approvals, d.log  # the paused session's approval was decided by a human through the inbox
    for t in tasks_of(platform, wi):
        assert_completed_by_orchestrator(platform, t["taskId"])
    decisions = platform.get("/v1/policies/msn-default/decisions?limit=1000")
    items = decisions["items"] if isinstance(decisions, dict) else decisions
    assert any("approval:inbox" in (x.get("labels") or []) and x["verdict"] == "allow" for x in items), \
        "no allow decision from the approval re-evaluation (__msn_approval)"


def test_t2_plan_approval_pauses_until_approved(platform: Platform, orch: Orchestrator) -> None:
    proj = platform.create_project("e2e-t2")
    wi = platform.create_work_item(proj, "T2")["workItemId"]
    hold = Driver(platform, orch, approve=lambda item: None if "plan:" in item.get("title", "") else True)
    st = hold.run(wi, lambda s: s.get("phase") == "awaiting_plan_approval", timeout=300)
    time.sleep(6)
    assert orch.describe("acme", wi)["phase"] == "awaiting_plan_approval"   # paused on the human
    assert "plan_approved" in (orch.describe("acme", wi).get("pending_signals") or [])
    go = Driver(platform, orch)
    st = go.run(wi, lambda s: s.get("phase") not in ("awaiting_plan_approval", "planning"), timeout=180)
    assert any("plan:" in i.get("title", "") for i in go.decided), go.log
    assert st["phase"] in ("in_progress", "verifying", "awaiting_approval", "releasing", "done"), st
    platform.post(f"/v1/work-items/{wi}:cancel", {"reason": "e2e: plan approval scenario complete"})


# ------------------------------------------------------------------------------------------------- (d)
def side_effect_file(task_id: str) -> Path | None:
    """The `slow` mock scenario appends `<task id>` to side-effects.txt inside the task's ownership dir."""
    ws = WORKSPACES / "acme" / task_id
    return next(iter(sorted(ws.glob("**/side-effects.txt"))), None) if ws.exists() else None


def test_harness_crash_resume_without_duplicate_side_effects(platform: Platform, driver: Driver, devstack: Any) -> None:
    proj = platform.create_project("e2e-crash", "slow")
    wi = platform.create_work_item(proj, "T1")["workItemId"]
    killed: dict[str, Any] = {}

    def maybe_kill(st: dict[str, Any]) -> None:
        if killed:
            return
        for t in st.get("tasks") or []:
            log = side_effect_file(str(t.get("platform_id")))
            if log is not None and log.read_text().strip():
                devstack("kill", "harness-runner")          # hard kill mid-task (during `sleep 25`)
                killed.update(task=t["platform_id"], at=time.time())
                time.sleep(3)
                devstack("start", "harness-runner", "--no-migrate")
                return

    st = driver.run(wi, lambda s: s.get("status") in DONE, timeout=900, on_poll=maybe_kill)
    assert killed, "the harness was never killed mid-task (side effect not observed)"
    assert st["status"] == "done"
    lines = side_effect_file(killed["task"]).read_text().split()  # type: ignore[union-attr]
    assert lines == [killed["task"]], f"side effect executed {len(lines)} times: {lines}"
    t = platform.get(f"/v1/tasks/{killed['task']}")
    assert t["status"] == "completed" and t["verificationStatus"] == "verified"
    audit = platform.get(f"/v1/audit/executions/{killed['task']}:reconstruct")
    assert any(e["eventType"] == "harness.session_resumed" for e in audit["events"]), \
        [e["eventType"] for e in audit["events"]]


# ------------------------------------------------------------------------------------------------- (e)
def test_cross_tenant_access_denied(platform: Platform, orch: Orchestrator) -> None:
    proj = platform.create_project("e2e-iso")
    wi = platform.create_work_item(proj, "T1")["workItemId"]
    other = Platform(GLOBEX)
    with pytest.raises(HttpError) as e:
        other.work_item(wi)
    assert e.value.status in (403, 404)
    assert wi not in {w["workItemId"] for w in other.get("/v1/work-items?limit=200")["items"]}
    with pytest.raises(HttpError) as e2:
        other.get(f"/v1/projects/{proj}")
    assert e2.value.status in (403, 404)
    # acme inbox items are invisible / undecidable for globex
    deadline = time.time() + 120
    acme_items: list[dict[str, Any]] = []
    while time.time() < deadline and not acme_items:
        acme_items = [i for i in platform.inbox(ACME_APPROVER, status="open") if i.get("workItemId") == wi]
        time.sleep(2)
    assert acme_items, "no acme inbox item to probe"
    assert not [i for i in other.inbox(GLOBEX, status="open") if i.get("workItemId") == wi]
    with pytest.raises(HttpError) as e3:
        other.post(f"/v1/inbox/{acme_items[0]['inboxItemId']}:decide", {"decision": "answer", "answer": "x"})
    assert e3.value.status in (403, 404)
    # orchestrator Describe with the wrong tenant
    with pytest.raises(grpc.RpcError):
        orch.describe("globex", wi)
    # AI memory admin: tenant comes from the token, never the query
    acme_mem = {m["memoryId"] for m in http("GET", f"{AI_HTTP}/v1/memory?limit=500", ACME_ADMIN)["items"]}
    globex_mem = {m["memoryId"] for m in http("GET", f"{AI_HTTP}/v1/memory?limit=500", GLOBEX)["items"]}
    assert not (acme_mem & globex_mem)
    with pytest.raises(HttpError) as e4:
        http("GET", f"{AI_HTTP}/v1/memory", None)
    assert e4.value.status == 401
    platform.post(f"/v1/work-items/{wi}:cancel", {"reason": "e2e isolation probe done"})


# ------------------------------------------------------------------------------------------------- (f)
def test_t1_sdlc_deliverables_recorded(orch: Orchestrator) -> None:
    """Every SDLC step leaves its deliverable records (docs/superpowers/plans/2026-12-02-sdlc-deliverables.md).
    Runs as tenant globex: no model key there, so every model step takes its rule twin (deterministic, no network)."""
    platform = Platform(token=GLOBEX)
    driver = Driver(platform, orch, tenant="globex", approver=GLOBEX)
    proj = platform.create_project("e2e-deliverables")
    wi = platform.create_work_item(proj, "T1")["workItemId"]
    run_to_done(driver, wi)

    d = platform.get(f"/v1/work-items/{wi}/deliverables")
    steps = d["steps"]
    assert [s["step"] for s in steps] == [1, 2, 3, 4, 5, 6, 7]
    items = {i["kind"]: i for s in steps for i in s["items"] if not i.get("supporting")}
    assert len(items) == 32, sorted(items)
    report = {k: (i["state"], i.get("view"), i.get("reason")) for k, i in items.items()}
    print("deliverables:", report)

    # steps 1–6 ran for this work item: each deliverable is a record, or explicitly not applicable with a reason
    for s in steps[:6]:
        for i in s["items"]:
            if i.get("supporting"):
                continue
            assert i["state"] in ("ready", "not_applicable"), (s["key"], i["kind"], i["state"], i.get("reason"))
            if i["state"] == "not_applicable":
                assert i.get("reason"), i["kind"]
            else:
                assert i.get("content") or i.get("viewData"), i["kind"]
    for k in ("business_requirements", "functional_requirements", "prd", "acceptance_criteria", "architecture_diagram",
              "technical_design_document", "security_design", "source_code", "test_cases", "qa_signoff"):
        assert items[k]["state"] == "ready", (k, items[k].get("reason"))
    assert items["architecture_diagram"]["view"] == "diagram"
    assert items["source_code"]["view"] == "code"
    # step 7 waits for a release that a human assembles: pending, never fabricated
    assert all(i["state"] in ("pending", "ready", "not_applicable") for i in steps[6]["items"])

    s = platform.get(f"/v1/deliverables/summary?workItemIds={wi}")
    assert s["items"][0]["total"] == 32 and s["items"][0]["ready"] >= 20, s
