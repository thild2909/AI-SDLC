# mypy: disable-error-code="import-untyped", allow-subclassing-any
"""FeatureGraph: a LangGraph StateGraph compiled from a WorkPlan (docs/03 §5.1, ARCHITECTURE §3).

Interrupt protocol shared with the Go orchestrator (services/control-plane/orchestrator/README.md, "AgentGraphService"):
the ORCHESTRATOR claims leases (WorkService.ClaimTask) and evaluates gates; the graph never claims a lease and never
marks a node completed without a `passed` verdict.

Per planned task four nodes (":" is reserved by LangGraph):  gate__<id> → wait__<id> ⇄ exec__<id> → done__<id>
- gate__<id>  runs once all dependencies reached done__ (join edges ⇒ fan-out/join). A failed/cancelled dependency
              stops the node; otherwise the Decision Plane `needs_human` point may require human input first
              (needs_input), else the node asks for a lease (lease_requested).
- wait__<id>  the ONLY node that calls `interrupt()`; it is side-effect free, so LangGraph re-running it on resume is
              harmless. It applies this task's part of the ResumeGraph input:
                leases[task]   → running (StartTask with exactly that fencing token)
                denied/revoked → lease_requested again
                verdicts[task] → passed ⇒ completed; needs_fix/rejected ⇒ new lease, rerun with guidance
                answers[task]  → approval granted / guidance for a rerun ⇒ lease_requested
                command=cancel → cancelled
- exec__<id>  HarnessService.StartTask(idempotency_key = thread:task:attempt, fencing_token = granted token) →
              AwaitOutcome. READY_FOR_VERIFICATION ⇒ awaiting_verification (evidence ids); ESCALATED/PAUSED ⇒
              needs_input (question = harness reason); FAILED/REFUSED/CANCELLED ⇒ failed (no retry without
              failure attribution — that is the orchestrator's decision). Never runs code itself.
Verifier tasks in the plan (role verifier) run on a different adapter/vendor than builders for T2+.

Team supervisors (role supervisor, task `T-sup-<team>`, output team-review@1; docs/modules/agent-organization.md):
- exec__<sup> parses the team review; members marked needs_fix are exposed to the orchestrator on the node
  (`team_review`, GraphNodeResult.outcome = "team-review@1 <json>" while awaiting verification).
- the orchestrator answers with verdicts[sup] = {verdict: needs_fix, reopen: {member: guidance}} (wil-team-supervisor):
  the supervisor goes to `awaiting_members`, each reopened member back to lease_requested with the guidance (its repair
  loop: new lease, new session, verification as usual). A reopened member that reaches a terminal status routes to
  wait__<sup> (not to its done node: its dependants already passed it); once every reopened member completed the
  supervisor re-runs (lease_requested) over the repaired results; a failed/cancelled member fails/cancels it.
"""
from __future__ import annotations

import json
import re
from collections.abc import Callable, Hashable
from dataclasses import dataclass, field
from typing import Annotated, Any, Literal, Protocol, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt
from msn.harness.v1 import harness_pb2 as hpb

from msn_ai.core.teams import supervised_team
from msn_ai.core.vocabulary import AgentRole, RiskTier
from msn_ai.decision import DecisionPlane, JudgmentRecord, ModelTierInput, NeedsHumanInput, default_plane
from msn_ai.decision.points import SizeEstimate
from msn_ai.decision.profiles import TIER_PROFILES
from msn_ai.product.models import AcceptanceCriterion, PlannedTask, WorkPlan

from .harness import HarnessGateway, build_contract, idempotency_key
from .roles import ROLES

# node statuses (protocol vocabulary) + internal "cancelled"
PENDING, LEASE_REQUESTED, RUNNING = "pending", "lease_requested", "running"
AWAITING_VERIFICATION, NEEDS_INPUT, COMPLETED, FAILED = "awaiting_verification", "needs_input", "completed", "failed"
CANCELLED = "cancelled"
#: a supervisor waiting for the member tasks its team review reopened (not an interrupt: members interrupt instead)
AWAITING_MEMBERS = "awaiting_members"
#: GraphNodeResult.outcome prefix of a supervisor node awaiting verification with members that need a fix
TEAM_REVIEW_OUTCOME = "team-review@1 "
INTERRUPT_STATUSES = frozenset({LEASE_REQUESTED, AWAITING_VERIFICATION, NEEDS_INPUT})
TERMINAL = frozenset({COMPLETED, FAILED, CANCELLED})
VERDICTS = frozenset({"passed", "needs_fix", "rejected"})
_REJECT_ANSWERS = frozenset({"reject", "rejected", "no", "deny", "denied", "abort", "cancel", "cancelled"})
#: answers that carry no guidance of their own ("retry" on an escalation, "approved", autopilot defaults)
_PLAIN_ANSWERS = frozenset({"retry", "approve", "approved", "yes", "ok", "resume", "continue", "answer in free text"})
_MARKER = re.compile(r"^\s*\[autopilot[^\]]*\]\s*", re.IGNORECASE)


def _decision_word(ans: dict[str, Any]) -> str:
    """The decision of a resume answer: explicit `decision` (escalation / approval items), else the answer text, with
    an `[autopilot …]` marker and any trailing ` — rationale` removed; lower-cased."""
    raw = str(ans.get("decision") or ans.get("answer") or "")
    word = _MARKER.sub("", raw).strip()
    word = re.split(r"\s+[—-]\s+", word, maxsplit=1)[0].strip().lower()
    return word


def _guidance(ans: dict[str, Any]) -> str:
    """Repair guidance from an escalation answer: the human's comment / free text — never a bare decision word or an
    autopilot placeholder or rationale (those used to be fed to the agent as if they were requirements)."""
    if str(ans.get("by") or "").lower().startswith("autopilot"):
        return ""
    for key in ("comment", "answer"):
        text = str(ans.get(key) or "").strip()
        if (not text or re.match(r"^\[?autopilot\b", text, re.IGNORECASE)
                or _decision_word({"answer": text}) in _PLAIN_ANSWERS | _REJECT_ANSWERS):
            continue
        return text
    return ""


_OUTCOME_STATUS = {
    hpb.OUTCOME_READY_FOR_VERIFICATION: AWAITING_VERIFICATION, hpb.OUTCOME_ESCALATED: NEEDS_INPUT,
    hpb.OUTCOME_PAUSED: NEEDS_INPUT, hpb.OUTCOME_REFUSED: FAILED, hpb.OUTCOME_FAILED: FAILED,
    hpb.OUTCOME_CANCELLED: FAILED,
}

RunStatus = Literal["running", "interrupted", "completed", "failed", "cancelled"]


def _merge(a: dict[str, Any] | None, b: dict[str, Any] | None) -> dict[str, Any]:
    return {**(a or {}), **(b or {})}


class FeatureState(TypedDict, total=False):
    tenant_id: str
    project_id: str
    principal: str
    work_item_id: str
    thread_id: str
    spec_id: str
    spec_version: int
    repo_ref: str
    base_commit: str
    tier: str
    plan: dict[str, Any]  # WorkPlan JSON (lets a restarted process rebuild the same graph from the checkpoint)
    acceptance: list[dict[str, Any]]
    nodes: Annotated[dict[str, Any], _merge]  # task_id → node record
    status: str


class NodeFn(Protocol):
    def __call__(self, state: FeatureState) -> dict[str, Any]: ...


@dataclass(frozen=True)
class GraphConfig:
    builder_adapter: str = "claude-code"
    verifier_adapter: str = "codex"  # different vendor than builders for T2+ (cross_vendor_verifier)
    # per-role harness binding (Omnigent multi-harness): role → adapter, overriding the builder default. Adapters that
    # cannot intercept tool calls before they run (codex) are only honoured for read-only roles; the harness refuses
    # them in writable sandboxes anyway (POLICY_DENY), so a misconfiguration falls back here instead of failing tasks.
    role_adapters: tuple[tuple[str, str], ...] = ()


@dataclass
class GraphDeps:
    harness: HarnessGateway
    plane: DecisionPlane = field(default_factory=default_plane)
    config: GraphConfig = field(default_factory=GraphConfig)
    # observability hook: (thread_id, task_id, running?) — lets GetGraphRun show `running` during StartTask/Await
    on_running: Callable[[str, str, bool], None] | None = None
    # execution-graph hook: (state, task, node record, verdict input) on every gate verdict applied to a node. Must be
    # idempotent (the wait node may re-run on resume) and must never raise into the graph (best effort recording).
    on_verdict: Callable[[FeatureState, PlannedTask, dict[str, Any], dict[str, Any]], None] | None = None


#: adapters whose tool calls all pass the harness pre-tool hook (mirror of the harness capability manifests)
FULLY_HOOKED_ADAPTERS = frozenset({"claude-code", "mock"})


def parse_role_adapters(spec: str) -> tuple[tuple[str, str], ...]:
    """`"qa=codex, reviewer=codex"` → (("qa", "codex"), ("reviewer", "codex")); unknown roles are ignored."""
    roles = {r.value for r in AgentRole}
    out: list[tuple[str, str]] = []
    for part in spec.split(","):
        role, _, adapter = part.partition("=")
        role, adapter = role.strip(), adapter.strip()
        if role in roles and adapter:
            out.append((role, adapter))
    return tuple(out)


def adapter_for(task: PlannedTask, tier: RiskTier, cfg: GraphConfig) -> str:
    if task.role is AgentRole.VERIFIER:
        return cfg.verifier_adapter if TIER_PROFILES[tier].cross_vendor_verifier else ""
    bound = dict(cfg.role_adapters).get(task.role.value)
    if bound:
        role = ROLES.get(task.role)
        read_only = role is not None and role.sandbox_profile == "readonly-analysis"
        if bound in FULLY_HOOKED_ADAPTERS or read_only:
            return bound
    return cfg.builder_adapter


def estimated_size(task: PlannedTask) -> SizeEstimate:
    """Coarse T-shirt size from the task's write scope (the plan carries no line estimate)."""
    n = len(task.ownership_paths)
    return "xs" if n == 0 else "s" if n == 1 else "m" if n <= 4 else "l"


def judge_model_tier(plane: DecisionPlane, task: PlannedTask, tier: RiskTier, attempt: int, tenant_id: str,
                     subject_id: str) -> dict[str, Any]:
    """`model_tier` judgment for one agent run (rule twin + closed-question model per the point's mode; shadow
    accumulates agreement stats). The TaskContract has no model-tier field (contract gap, see README), so the decision is
    recorded on the node (`model_tier`, `model_tier_decided_by`) and in policy.judgments; the harness keeps using the
    role's `model_tier_hint`. Best effort: a judgment failure never blocks the run."""
    try:
        rec: JudgmentRecord[Any] = plane.decide("model_tier", ModelTierInput(role=task.role, risk_tier=tier,
                                                        estimated_size=estimated_size(task),
                                                        prior_failures=max(0, attempt - 1)),
                           tenant_id, subject_kind="task", subject_id=subject_id)
    except Exception:  # noqa: BLE001 - judgment recording is advisory here
        return {}
    return {"model_tier": str(getattr(rec.decision, "value", rec.decision)),
            "model_tier_decided_by": rec.decided_by.value, "model_tier_judgment": rec.judgment_id}


def run_status(state: FeatureState, plan: WorkPlan) -> RunStatus:
    nodes = state.get("nodes", {})
    statuses = [nodes.get(t.id, {}).get("status", PENDING) for t in plan.tasks]
    if all(s == COMPLETED for s in statuses):
        return "completed"
    if any(s == CANCELLED for s in statuses):
        return "cancelled"
    return "failed"


def _node(state: FeatureState, tid: str) -> dict[str, Any]:
    rec: dict[str, Any] = dict(state.get("nodes", {}).get(tid) or {})
    return rec or {"task_id": tid, "status": PENDING, "attempt": 0}


def _set(tid: str, rec: dict[str, Any], **kw: Any) -> dict[str, Any]:
    return {"nodes": {tid: {**rec, **kw}}}


# ------------------------------------------------------------------ gate
def make_gate_node(task: PlannedTask, deps: GraphDeps) -> NodeFn:
    tid = task.id

    def gate(state: FeatureState) -> dict[str, Any]:
        rec = _node(state, tid)
        if rec["status"] != PENDING:
            return {}
        nodes = state.get("nodes", {})
        for d in task.depends_on:
            st = nodes.get(d, {}).get("status", PENDING)
            if st == CANCELLED:
                return _set(tid, rec, status=CANCELLED, reason=f"dependency {d} cancelled")
            if st != COMPLETED:  # contract-first: dependants wait for the upstream contract's passed verdict
                return _set(tid, rec, status=PENDING, blocked=True, reason=f"dependency {d} is {st}")
        tier = RiskTier(state["tier"])
        nh: JudgmentRecord[bool] = deps.plane.decide(
            "needs_human", NeedsHumanInput(risk_tier=tier, autonomy=TIER_PROFILES[tier].max_autonomy,
                                           side_effect_class=task.side_effect_class),
            state["tenant_id"], subject_kind="task", subject_id=tid)
        if nh.decision:
            q = f"Approve running {tid} ({task.role.value}, {task.side_effect_class.value}): " + "; ".join(nh.reasons)
            return _set(tid, rec, status=NEEDS_INPUT, question=q, input_kind="approval", inbox_item_id="")
        return _set(tid, rec, status=LEASE_REQUESTED)

    return gate


# ------------------------------------------------------------------ wait (interrupt)
def make_wait_node(task: PlannedTask, deps: GraphDeps | None = None) -> NodeFn:
    tid = task.id

    def wait(state: FeatureState) -> dict[str, Any]:
        rec = _node(state, tid)
        status = rec["status"]
        if status == AWAITING_MEMBERS:
            nxt = members_settled(state, tid, rec)
            if nxt is None:
                return {"nodes": {tid: {**rec, "fanout": False}}} if rec.get("fanout") else {}
            # every reopened member completed ⇒ lease_requested (the router loops back here and the node interrupts
            # with that status, so the snapshot shows it); a failed / cancelled member ⇒ terminal
            return {"nodes": {tid: nxt}}
        if status not in INTERRUPT_STATUSES:
            return {}
        payload = {"task_id": tid, "kind": status, "question": rec.get("question", ""),
                   "evidence_ids": rec.get("evidence_ids", []), "attempt": rec.get("attempt", 0),
                   "session_id": rec.get("session_id", "")}
        if status == NEEDS_INPUT:
            payload.update(input_kind=rec.get("input_kind", ""), inbox_item_id=rec.get("inbox_item_id", ""))
        inp = interrupt(payload)
        inp = inp if isinstance(inp, dict) else {}
        verdict = (inp.get("verdicts") or {}).get(tid) if status == AWAITING_VERIFICATION else None
        if (deps is not None and deps.on_verdict is not None and isinstance(verdict, dict)
                and verdict.get("verdict") in VERDICTS and inp.get("command") != "cancel"):
            try:
                deps.on_verdict(state, task, rec, verdict)
            except Exception:  # noqa: BLE001, S110 - recording never changes the graph's decision
                pass
        if (isinstance(verdict, dict) and verdict.get("verdict") == "needs_fix" and isinstance(verdict.get("reopen"), dict)
                and verdict["reopen"] and inp.get("command") != "cancel"):
            return reopen_members(state, task, rec, verdict)
        return apply_input(tid, rec, inp)

    return wait


def reopen_members(state: FeatureState, task: PlannedTask, rec: dict[str, Any], verdict: dict[str, Any]) -> dict[str, Any]:
    """Team review needs_fix (orchestrator verdict with `reopen`): the supervisor waits for its members; each reopened
    member (only the supervisor's own members) is sent back to lease_requested with the supervisor's guidance."""
    nodes = state.get("nodes", {})
    reopen = {str(m): str(g or "") for m, g in verdict["reopen"].items() if m in task.depends_on}
    if not reopen:
        return apply_input(task.id, rec, {"verdicts": {task.id: {k: v for k, v in verdict.items() if k != "reopen"}}})
    out: dict[str, Any] = {task.id: {**rec, "status": AWAITING_MEMBERS, "fencing_token": 0, "verdict": "needs_fix",
                                     "reopened": sorted(reopen), "fanout": True,
                                     "guidance": str(verdict.get("guidance") or ""),
                                     "reason": f"team review: {', '.join(sorted(reopen))} need a fix"}}
    for m, g in sorted(reopen.items()):
        mrec = dict(nodes.get(m) or {"task_id": m, "attempt": 0})
        out[m] = {**mrec, "status": LEASE_REQUESTED, "fencing_token": 0, "verdict": "needs_fix",
                  "guidance": f"Team review by {task.id}: {g}" if g else f"Team review by {task.id}: fix requested",
                  "reopened_by": task.id, "reason": "team review needs_fix"}
    return {"nodes": out}


def members_settled(state: FeatureState, tid: str, rec: dict[str, Any]) -> dict[str, Any] | None:
    """Supervisor in awaiting_members: None while a reopened member is still being repaired, else its next record —
    lease_requested (all completed: re-review), failed / cancelled (a member failed / was cancelled)."""
    nodes = state.get("nodes", {})
    sts = {m: str((nodes.get(m) or {}).get("status", PENDING)) for m in rec.get("reopened") or []}
    if any(s == CANCELLED for s in sts.values()):
        return {**rec, "status": CANCELLED, "fanout": False, "reason": "a reopened member task was cancelled"}
    bad = sorted(m for m, s in sts.items() if s == FAILED)
    if bad:
        return {**rec, "status": FAILED, "fanout": False, "reason": f"reopened member task(s) failed: {', '.join(bad)}"}
    if all(s == COMPLETED for s in sts.values()):
        repaired = ", ".join(sorted(sts))
        return {**rec, "status": LEASE_REQUESTED, "fanout": False, "fencing_token": 0,
                "guidance": f"Re-review the team after the repairs of {repaired} (previous review: {rec.get('guidance', '')})",
                "reason": f"members repaired: {repaired}"}
    return None


def addresses(task_id: str, status: str, inp: dict[str, Any]) -> bool:
    """Does this ResumeGraph input address a node of this task in this status?"""
    if inp.get("command") == "cancel":
        return True
    if task_id in (inp.get("revoked") or {}):
        return True
    if status == LEASE_REQUESTED:
        return task_id in (inp.get("leases") or {}) or task_id in (inp.get("denied") or {})
    if status == AWAITING_VERIFICATION:
        return task_id in (inp.get("verdicts") or {})
    if status == NEEDS_INPUT:
        return task_id in (inp.get("answers") or {})
    return False


def _grant(tid: str, rec: dict[str, Any], inp: dict[str, Any]) -> dict[str, Any] | None:
    """A lease for this task with a token strictly greater than any token it used before ⇒ running."""
    lease = (inp.get("leases") or {}).get(tid)
    if not isinstance(lease, dict):
        return None
    token = int(float(lease.get("fencing_token") or 0))
    if token <= int(rec.get("last_token") or 0):
        return None  # stale or replayed grant: never start with a non-increasing token
    return {**rec, "status": RUNNING, "fencing_token": token, "last_token": token,
            "platform_task_id": str(lease.get("task_id") or tid), "lease_expires_at": str(lease.get("expires_at", "")),
            "attempt": int(rec.get("attempt", 0)) + 1}


def apply_input(tid: str, rec: dict[str, Any], inp: dict[str, Any]) -> dict[str, Any]:
    status = rec["status"]
    if inp.get("command") == "cancel":
        return _set(tid, rec, status=CANCELLED, reason="cancelled by orchestrator")
    nxt: dict[str, Any] | None = None
    revoked = inp.get("revoked") or {}
    answered = status == NEEDS_INPUT and tid in (inp.get("answers") or {})
    if tid in revoked and not answered:  # an answer to this node wins (it re-requests a lease anyway)
        nxt = {**rec, "status": LEASE_REQUESTED, "fencing_token": 0, "reason": f"lease revoked: {revoked[tid]}"}
    elif status == LEASE_REQUESTED:
        denied = inp.get("denied") or {}
        if tid in denied and tid not in (inp.get("leases") or {}):
            nxt = {**rec, "status": LEASE_REQUESTED, "reason": f"lease denied: {denied[tid]}"}
        else:
            nxt = rec
    elif status == AWAITING_VERIFICATION:
        v = (inp.get("verdicts") or {}).get(tid)
        if isinstance(v, dict) and v.get("verdict") in VERDICTS:
            if v["verdict"] == "passed":
                return _set(tid, rec, status=COMPLETED, gate_summary_hash=str(v.get("gate_summary_hash", "")),
                            fencing_token=0, reason="verdict passed")
            guidance = str(v.get("guidance") or "")
            failures = [str(f) for f in (v.get("failures") or [])]
            # needs_fix / rejected: the next run happens under a NEW lease token, with the verifier's guidance
            nxt = {**rec, "status": LEASE_REQUESTED, "fencing_token": 0, "verdict": v["verdict"],
                   "guidance": "\n".join(x for x in [guidance, *failures] if x), "reason": f"verdict {v['verdict']}"}
    elif status == NEEDS_INPUT:
        a = (inp.get("answers") or {}).get(tid)
        if a is not None:
            ans = a if isinstance(a, dict) else {"answer": str(a)}
            word = _decision_word(ans)
            by = str(ans.get("by", "") or "human")
            if rec.get("input_kind") == "session_approval":
                # the harness owns that approval and reads its decision on resume: just resume the session
                nxt = {**rec, "status": LEASE_REQUESTED, "input_kind": "", "question": "", "inbox_item_id": "",
                       "answered_by": str(ans.get("by", ""))}
            elif rec.get("input_kind") == "approval":
                if word in _REJECT_ANSWERS:
                    return _set(tid, rec, status=FAILED, reason=f"approval refused by {by}", inbox_item_id="")
                nxt = {**rec, "status": LEASE_REQUESTED, "approved_by": str(ans.get("by", "")), "input_kind": "",
                       "question": "", "inbox_item_id": ""}
            else:
                if word in _REJECT_ANSWERS:
                    # "cancel" on a harness escalation ends the task (it used to be fed back as repair guidance)
                    return _set(tid, rec, status=CANCELLED, reason=f"escalation cancelled by {by}", input_kind="",
                                question="", inbox_item_id="")
                nxt = {**rec, "status": LEASE_REQUESTED, "guidance": _guidance(ans), "input_kind": "", "question": "",
                       "answered_by": str(ans.get("by", "")), "inbox_item_id": ""}
    if nxt is None:
        return {}  # input did not address this node: it stays where it is (wait loops and interrupts again)
    if nxt["status"] == LEASE_REQUESTED and tid in revoked:
        nxt = {**nxt, "fencing_token": 0}  # the lease died while the node waited: never reuse its token
    if nxt["status"] == LEASE_REQUESTED:
        granted = _grant(tid, nxt, inp)
        if granted is not None:
            nxt = granted
    return {"nodes": {tid: nxt}}


# ------------------------------------------------------------------ exec (harness)
def upstream_base(state: FeatureState, task: PlannedTask) -> str:
    """Where a task's workspace starts: the published heads of its (completed) dependencies, comma-separated when
    several (the harness merges them before the agent starts; a conflict refuses the task). A root task — or one whose
    dependencies changed nothing — starts from the work item's base commit. This is what lets the verifier see the
    builder's change."""
    nodes = state.get("nodes", {})
    heads = [str(nodes.get(d, {}).get("head_commit") or "") for d in task.depends_on]
    heads = list(dict.fromkeys(h for h in heads if h))
    return ",".join(heads) if heads else str(state.get("base_commit", ""))


def _output(nodes: dict[str, Any], tid: str) -> dict[str, Any]:
    raw = (nodes.get(tid) or {}).get("output_json") or ""
    try:
        doc = json.loads(raw) if raw else {}
    except (TypeError, ValueError):
        return {}
    return doc if isinstance(doc, dict) else {}


def api_spec_of(nodes: dict[str, Any], tid: str) -> dict[str, Any] | None:
    """The api-spec@1 a builder published (harness output_json `api_spec`), else None."""
    spec = _output(nodes, tid).get("api_spec")
    return spec if isinstance(spec, dict) and spec.get("paths") else None


def upstream_artifacts(state: FeatureState, task: PlannedTask, by_id: dict[str, PlannedTask]) -> dict[str, str]:
    """Design artifacts (design-note@1 contract / ui-spec@1 UI spec / data-model@1 data model / test-plan@1, harness
    TaskOutcome.output_json) of every upstream design task — direct or transitive (a QA task behind a developer still
    gets the contract) — plus the ACTUAL api-spec@1 of every upstream backend / integration builder (post-implementation
    spec sync). When an actual API spec exists it is preferred: the architect's design-time contract is left out. The
    plan's layer gates decide who sees what: a frontend builder depends on the UI spec (and, through it, the
    contract), a backend builder on the contract and the data model.

    Team supervisors additionally get each member's result (its result summary and api spec, never the conversation);
    a member reopened by its supervisor gets its sibling members' api specs (the frontend repairs against the API the
    backend actually built)."""
    nodes = state.get("nodes", {})
    seen: set[str] = set()
    stack = list(task.depends_on)
    reopened_by = str(_node(state, task.id).get("reopened_by") or "")
    if reopened_by in by_id:
        stack.extend(d for d in by_id[reopened_by].depends_on if d != task.id)
    while stack:
        d = stack.pop()
        if d in seen or d not in by_id:
            continue
        seen.add(d)
        stack.extend(by_id[d].depends_on)
    specs = {d: json.dumps(s, sort_keys=True) for d in sorted(seen) if (s := api_spec_of(nodes, d)) is not None}
    out = {d: str(nodes.get(d, {}).get("output_json") or "") for d in sorted(seen)
           if by_id[d].output_contract and nodes.get(d, {}).get("output_json")
           and not (specs and by_id[d].role is AgentRole.ARCHITECT)}
    out.update(specs)
    if task.role is AgentRole.SUPERVISOR:
        for d in task.depends_on:
            doc = _output(nodes, d)
            if d in out or not doc:
                continue
            out[d] = json.dumps(doc, sort_keys=True)
    return out


def make_exec_node(task: PlannedTask, plan: WorkPlan, deps: GraphDeps) -> NodeFn:
    tid = task.id
    role = ROLES.get(task.role)
    by_id = {t.id: t for t in plan.tasks}

    def execute(state: FeatureState) -> dict[str, Any]:
        rec = _node(state, tid)
        if rec["status"] != RUNNING or int(rec.get("fencing_token") or 0) <= 0:
            return {}  # only ever start with a granted token
        tier = RiskTier(state["tier"])
        token = int(rec["fencing_token"])
        attempt = int(rec.get("attempt", 1))
        upstream = {d: by_id[d].output_contract for d in task.depends_on if by_id[d].output_contract}
        artifacts = upstream_artifacts(state, task, by_id)
        base = upstream_base(state, task)
        mt = judge_model_tier(deps.plane, task, tier, attempt, state["tenant_id"],
                              subject_id=f"{state['work_item_id']}:{tid}:{attempt}")
        contract = build_contract(
            tenant_id=state["tenant_id"], project_id=state.get("project_id", ""), work_item_id=state["work_item_id"],
            task=task, tier=tier, spec_id=state.get("spec_id", ""), spec_version=int(state.get("spec_version", 0)),
            acceptance=[AcceptanceCriterion.model_validate(a) for a in state.get("acceptance", [])],
            repo_ref=state.get("repo_ref", ""), base_commit=base, upstream_contracts=upstream, upstream_artifacts=artifacts,
            principal=state.get("principal", ""), guidance=str(rec.get("guidance", "")),
            platform_task_id=str(rec.get("platform_task_id") or tid))
        if deps.on_running:
            deps.on_running(state["thread_id"], tid, True)
        started: Any = None
        try:
            if rec.get("resume_session") and rec.get("session_id"):
                session = deps.harness.resume(hpb.ResumeRequest(
                    session=hpb.SessionRef(tenant_id=state["tenant_id"], session_id=rec["session_id"]),
                    checkpoint_id=str(rec.get("checkpoint_id", "")), fencing_token=token))
            else:
                session = deps.harness.start_task(hpb.StartTaskRequest(
                    idempotency_key=idempotency_key(state["thread_id"], tid, attempt), fencing_token=token,
                    contract=contract, adapter_hint=adapter_for(task, tier, deps.config),
                    sandbox_profile=role.sandbox_profile if role else "readonly-analysis"))
            started = session
            outcome = deps.harness.await_outcome(hpb.SessionRef(tenant_id=state["tenant_id"],
                                                                session_id=session.session_id))
        except Exception as exc:  # noqa: BLE001 - classified below; anything else still fails the graph
            if not _needs_new_lease(exc):
                raise
            # The harness restarted / lost the session, or refused this (now stale) fencing token: never fail the whole
            # graph for it — request a fresh lease; the orchestrator retires the old token (OUTCOME_ prefix) and the
            # session resumes from its last checkpoint under the new one.
            sid = started.session_id if started is not None else str(rec.get("session_id") or "")
            return _set(tid, rec, status=LEASE_REQUESTED, outcome="OUTCOME_PAUSED", session_id=sid,
                        reason=f"harness session needs a new lease: {str(exc)[:200]}", resume_session=bool(sid))
        finally:
            if deps.on_running:
                deps.on_running(state["thread_id"], tid, False)
        status = _OUTCOME_STATUS.get(outcome.outcome, FAILED)
        reason = outcome.reason or (outcome.error.message if outcome.HasField("error") else "")
        upd: dict[str, Any] = dict(
            status=status, outcome=hpb.Outcome.Name(outcome.outcome), reason=reason,
            evidence_ids=list(outcome.evidence_ids), session_id=session.session_id,
            checkpoint_id=outcome.checkpoint_id, inbox_item_id=outcome.inbox_item_id, head_commit=outcome.head_commit,
            diff_ref=outcome.diff_ref, resume_session=outcome.outcome == hpb.OUTCOME_PAUSED, guidance="",
            output_json=outcome.output_json, team_review=team_review_of(task, outcome.output_json), **mt)
        if outcome.outcome == hpb.OUTCOME_PAUSED and not outcome.inbox_item_id:
            # paused without a human wait (runner lost / drained): no question for a human — re-request a lease;
            # the orchestrator retires the old token and the session resumes from its checkpoint under the new one
            upd["status"] = LEASE_REQUESTED
        elif status == NEEDS_INPUT:
            # PAUSED with an Inbox item = the session waits on an in-session approval the harness requested (it reads
            # the decision itself on resume); ESCALATED = the harness gave up and opened an escalation (retry | cancel)
            kind = "session_approval" if outcome.outcome == hpb.OUTCOME_PAUSED else "escalation"
            upd.update(input_kind=kind, question=reason or f"{tid} needs human input")
        return _set(tid, rec, **upd)

    return execute


def team_review_of(task: PlannedTask, output_json: str) -> dict[str, Any]:
    """Supervisor output (team-review@1) → {"team", "needs_fix": {member: guidance}, "findings": [...]}, restricted to the
    supervisor's own members; {} for other roles, a passing review or an unparsable output."""
    if task.role is not AgentRole.SUPERVISOR or not output_json:
        return {}
    try:
        doc = json.loads(output_json)
    except (TypeError, ValueError):
        return {}
    if not isinstance(doc, dict):
        return {}
    fixes: dict[str, str] = {}
    for m in doc.get("members") or []:
        if isinstance(m, dict) and m.get("verdict") == "needs_fix" and m.get("task_id") in task.depends_on:
            fixes[str(m["task_id"])] = str(m.get("guidance") or "; ".join(str(f) for f in m.get("findings") or [])
                                          or "supervisor requested changes")
    if not fixes:
        return {}
    findings = [str(f.get("summary")) for f in doc.get("integration_findings") or [] if isinstance(f, dict) and f.get("summary")]
    team = supervised_team(task.id)
    return {"team": team.value if team else str(doc.get("team") or ""), "needs_fix": fixes, "findings": findings[:20]}


def team_review_outcome(rec: dict[str, Any]) -> str:
    """GraphNodeResult.outcome of a supervisor awaiting verification whose review reopens members (else "")."""
    tr = rec.get("team_review")
    if rec.get("status") != AWAITING_VERIFICATION or not isinstance(tr, dict) or not tr.get("needs_fix"):
        return ""
    return TEAM_REVIEW_OUTCOME + json.dumps(tr, sort_keys=True, separators=(",", ":"))


def _needs_new_lease(exc: Exception) -> bool:
    """Harness errors a fresh lease recovers from: a stale fencing token (the session moved on, e.g. after a runner
    restart) or the harness being unavailable (restarting). Detected by gRPC code + details, never by type alone."""
    code = getattr(exc, "code", None)
    name = getattr(code(), "name", "") if callable(code) else ""
    details = str(getattr(exc, "details", lambda: "")() if callable(getattr(exc, "details", None)) else exc)
    return name == "UNAVAILABLE" or (name in ("ABORTED", "FAILED_PRECONDITION") and "STALE_FENCING_TOKEN" in details) \
        or "STALE_FENCING_TOKEN" in str(exc)


# ------------------------------------------------------------------ routing + build
def _after_gate(tid: str) -> Callable[[FeatureState], str]:
    def route(state: FeatureState) -> str:
        return "wait" if _node(state, tid)["status"] in INTERRUPT_STATUSES else "done"

    return route


def _after_wait(tid: str) -> Callable[[FeatureState], str | list[str]]:
    def route(state: FeatureState) -> str | list[str]:
        rec = _node(state, tid)
        st = rec["status"]
        if st == RUNNING:
            return "exec"
        if st == AWAITING_MEMBERS:
            # fan out to the reopened members once; later visits (a member finished, others still repairing) end here
            return [f"member:{m}" for m in rec.get("reopened") or []] if rec.get("fanout") else "end"
        if st in TERMINAL:
            return "sup" if rec.get("reopened_by") else "done"
        return "wait"

    return route


def _after_exec(tid: str) -> Callable[[FeatureState], str]:
    def route(state: FeatureState) -> str:
        rec = _node(state, tid)
        if rec["status"] in INTERRUPT_STATUSES:
            return "wait"
        return "sup" if rec.get("reopened_by") else "done"

    return route


def build_feature_graph(plan: WorkPlan, deps: GraphDeps) -> StateGraph[FeatureState]:
    g: StateGraph[FeatureState] = StateGraph(FeatureState)
    # member → its supervisor (team review repair loop): a reopened member returns to wait__<supervisor>
    sup_of = {d: t.id for t in plan.tasks if t.role is AgentRole.SUPERVISOR for d in t.depends_on}
    by_id = {t.id: t for t in plan.tasks}
    for t in (by_id[i] for i in plan.topological_order()):  # a join edge needs its source nodes added first
        gate_n, wait_n, exec_n, done_n = f"gate__{t.id}", f"wait__{t.id}", f"exec__{t.id}", f"done__{t.id}"
        g.add_node(gate_n, make_gate_node(t, deps))
        g.add_node(wait_n, make_wait_node(t, deps))
        g.add_node(exec_n, make_exec_node(t, plan, deps))
        g.add_node(done_n, lambda state: {})
        back: dict[Hashable, str] = {"sup": f"wait__{sup_of[t.id]}" if t.id in sup_of else done_n}
        members: dict[Hashable, str] = {}
        if t.role is AgentRole.SUPERVISOR:
            members = {f"member:{d}": f"wait__{d}" for d in t.depends_on}
            members["end"] = END
        g.add_conditional_edges(gate_n, _after_gate(t.id), {"wait": wait_n, "done": done_n})
        g.add_conditional_edges(wait_n, _after_wait(t.id), {"exec": exec_n, "done": done_n, "wait": wait_n, **back, **members})
        g.add_conditional_edges(exec_n, _after_exec(t.id), {"wait": wait_n, "done": done_n, **back})
        if not t.depends_on:
            g.add_edge(START, gate_n)
        elif len(t.depends_on) == 1:
            g.add_edge(f"done__{t.depends_on[0]}", gate_n)
        else:
            g.add_edge([f"done__{d}" for d in t.depends_on], gate_n)  # join: waits for all dependencies

    def finalize(state: FeatureState) -> dict[str, Any]:
        return {"status": run_status(state, plan)}

    g.add_node("finalize", finalize)
    g.add_edge([f"done__{s}" for s in plan.sinks()], "finalize")
    g.add_edge("finalize", END)
    return g


def recursion_limit(plan: WorkPlan) -> int:
    return 40 * (len(plan.tasks) + 2) + 100
