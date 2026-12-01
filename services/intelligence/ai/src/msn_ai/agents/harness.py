# mypy: disable-error-code="import-untyped", allow-subclassing-any
"""Gateway to the Agent Harness (msn.harness.v1.HarnessService) plus the TaskContract compiler used by FeatureGraph
nodes.

Graph nodes NEVER execute work: with the fencing token granted by the ORCHESTRATOR (which claims leases via
WorkService.ClaimTask) they ask the harness to "Execute T as role" (StartTask, idempotent by key) and block on
AwaitOutcome. The harness owns adapter, sandbox, tools, hooks, retries and evidence.
"""
from __future__ import annotations

import hashlib
import math
from decimal import Decimal
from typing import Protocol

import grpc
from google.protobuf import json_format
from msn.common.v1 import common_pb2 as cpb
from msn.harness.v1 import harness_pb2 as hpb
from msn.harness.v1 import harness_pb2_grpc as hgrpc

from msn_ai.core.vocabulary import AUTONOMY_TO_PB, RISK_TO_PB, ROLE_TO_PB, Autonomy, RiskTier, at_least
from msn_ai.decision.profiles import TIER_PROFILES
from msn_ai.product.convert import ac_to_pb, budget_to_pb
from msn_ai.product.models import AcceptanceCriterion, PlannedTask

from .roles import ROLES

PROTECTED_PATHS = [".github/**", ".claude/**", "AGENTS.md", "CLAUDE.md", "**/.eslintrc*", "**/tsconfig*.json",
                   "**/pyproject.toml", "**/package.json", "**/*.lock", "**/pnpm-lock.yaml", "evaluators/**"]


class HarnessGateway(Protocol):
    def start_task(self, req: hpb.StartTaskRequest) -> hpb.TaskSession: ...

    def await_outcome(self, ref: hpb.SessionRef) -> hpb.TaskOutcome: ...

    def resume(self, req: hpb.ResumeRequest) -> hpb.TaskSession: ...


class GrpcHarness:
    def __init__(self, channel: grpc.Channel, start_timeout_sec: float = 30.0,
                 await_timeout_sec: float | None = None) -> None:
        self._stub = hgrpc.HarnessServiceStub(channel)
        self._start_timeout = start_timeout_sec
        self._await_timeout = await_timeout_sec  # None: block until terminal/paused (long-running agent work)

    def start_task(self, req: hpb.StartTaskRequest) -> hpb.TaskSession:
        resp: hpb.TaskSession = self._stub.StartTask(req, timeout=self._start_timeout)
        return resp

    def await_outcome(self, ref: hpb.SessionRef) -> hpb.TaskOutcome:
        resp: hpb.TaskOutcome = self._stub.AwaitOutcome(ref, timeout=self._await_timeout)
        return resp

    def resume(self, req: hpb.ResumeRequest) -> hpb.TaskSession:
        resp: hpb.TaskSession = self._stub.Resume(req, timeout=self._start_timeout)
        return resp


# ------------------------------------------------------------------ contract hash (harness convention)
def _canon_number(v: float) -> str:
    if isinstance(v, bool):
        raise TypeError("bool is not a number")
    if isinstance(v, int):
        return str(v)
    if math.isinf(v) or math.isnan(v):
        raise ValueError(f"invalid number {v!r}")
    if v == math.trunc(v) and abs(v) < 1e15:
        return str(int(v))
    return format(Decimal(repr(v)), "f")


_SHORT_ESCAPES = {'"': '\\"', "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t"}


def _canon_string(s: str) -> str:
    out = ['"']
    for ch in s.replace("\x00", "�"):
        o = ord(ch)
        if ch in _SHORT_ESCAPES:
            out.append(_SHORT_ESCAPES[ch])
        elif o < 0x20 or o in (0x2028, 0x2029):
            out.append(f"\\u{o:04x}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def canonical_json(v: object) -> str:
    """Byte-compatible with the harness `canon` package (Go): sorted keys, no whitespace, integral numbers as
    integers, other numbers in plain shortest form, Go encoding/json string escaping (HTML escaping off)."""
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, (int, float)):
        return _canon_number(v)
    if isinstance(v, str):
        return _canon_string(v)
    if isinstance(v, (list, tuple)):
        return "[" + ",".join(canonical_json(x) for x in v) + "]"
    if isinstance(v, dict):
        return "{" + ",".join(f"{_canon_string(str(k))}:{canonical_json(v[k])}" for k in sorted(v, key=str)) + "}"
    raise TypeError(f"canonical_json: unexpected type {type(v).__name__}")


def contract_hash(c: cpb.TaskContract) -> str:
    """`contract_hash` exactly as the harness verifies it (internal/contract.HashOf): sha256 of the canonical
    protojson (proto field names, defaults omitted) of the contract with an empty contract_hash."""
    cp = cpb.TaskContract()
    cp.CopyFrom(c)
    cp.contract_hash = ""
    d = json_format.MessageToDict(cp, preserving_proto_field_name=True)
    return hashlib.sha256(canonical_json(d).encode("utf-8")).hexdigest()


# ------------------------------------------------------------------ contract compiler
CONTEXT_PROFILE = {RiskTier.T0: "lean", RiskTier.T1: "lean", RiskTier.T2: "standard", RiskTier.T3: "deep",
                   RiskTier.T4: "deep"}


def required_checks(task: PlannedTask, tier: RiskTier) -> list[str]:
    role = ROLES.get(task.role)
    if role is None or not role.can_write():
        # A required check must be runnable by the role (test.run / lint.run). Read-only roles without either
        # capability (e.g. the architect's contract task) cannot satisfy one — the task would fail forever on
        # "capability test.run is not in the task's allowed …". Their output is checked by the verifier and the gates.
        caps = set(role.effective_capabilities()) if role is not None else set()
        return ["evidence_review"] if caps & {"test.run", "lint.run"} else []
    checks = ["lint", "typecheck", "unit_tests"]
    if at_least(tier, RiskTier.T2):
        checks.append("integration_tests")
    if at_least(tier, RiskTier.T3):
        checks += ["secret_scan", "sast"]
    return checks


def idempotency_key(thread_id: str, task_id: str, attempt: int) -> str:
    return f"{thread_id}:{task_id}:{attempt}"


def build_contract(*, tenant_id: str, project_id: str, work_item_id: str, task: PlannedTask, tier: RiskTier,
                   spec_id: str, spec_version: int, acceptance: list[AcceptanceCriterion], repo_ref: str,
                   base_commit: str, upstream_contracts: dict[str, str], principal: str, guidance: str = "",
                   platform_task_id: str = "") -> cpb.TaskContract:
    role = ROLES.get(task.role)
    profile = TIER_PROFILES[tier]
    acs = [a for a in acceptance if a.ac_id in set(task.acceptance_refs)] or list(acceptance)
    goal = task.title
    if upstream_contracts:
        goal += "\nImplement strictly against the approved interface contract(s): " + ", ".join(
            f"{k}={v}" for k, v in sorted(upstream_contracts.items()))
    if guidance:
        goal += f"\nRepair guidance from verification / human input (address every point):\n{guidance}"
    if task.output_contract:
        goal += f"\nYour output must include the interface contract published as {task.output_contract}."
    autonomy: Autonomy = profile.max_autonomy
    c = cpb.TaskContract(
        task_id=platform_task_id or task.id, work_item_id=work_item_id,
        scope=cpb.TenantScope(tenant_id=tenant_id, project_id=project_id, principal=principal,
                              role=ROLE_TO_PB[task.role]),
        role=ROLE_TO_PB[task.role], goal=goal, spec_id=spec_id, spec_version=spec_version,
        acceptance=[ac_to_pb(a) for a in acs], protected_paths=PROTECTED_PATHS,
        ownership_paths=task.ownership_paths,
        allowed_capabilities=role.effective_capabilities() if role else [],
        forbidden_actions=role.denied_expanded() if role else [],
        risk_tier=RISK_TO_PB[tier], autonomy=AUTONOMY_TO_PB[autonomy], budget=budget_to_pb(task.budget),
        memory_profile=role.memory_profile if role else "", context_profile=CONTEXT_PROFILE[tier],
        required_checks=required_checks(task, tier), no_open_unknowns_above="low" if at_least(tier, RiskTier.T3)
        else "medium", escalation_sla_minutes=60 if profile.requires_threat_model else 240,
        repo_ref=repo_ref, base_commit=base_commit,
    )
    c.contract_hash = contract_hash(c)
    return c
