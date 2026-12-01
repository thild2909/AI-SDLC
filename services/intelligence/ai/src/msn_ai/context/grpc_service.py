"""gRPC ContextService (api/proto/msn/ai/v1/ai.proto `Assemble`) over ContextEngine. `register(server, deps)` mounts it."""
from __future__ import annotations

from collections.abc import Iterable
from typing import Any, cast

import grpc  # type: ignore[import-untyped,unused-ignore]
from google.protobuf import json_format, struct_pb2  # type: ignore[import-untyped,unused-ignore]
from msn.ai.v1 import ai_pb2, ai_pb2_grpc  # type: ignore[import-untyped,unused-ignore]

from msn_ai.core.vocabulary import RISK_FROM_PB, ROLE_FROM_PB, AgentRole
from msn_ai.memory.errors import MemoryError
from msn_ai.memory.types import MemoryActor

from .budget import ContextBudgetError, ContextError
from .engine import ContextEngine
from .profiles import ProfileName
from .sources import BuiltinContextSources, ContextSources
from .types import AcceptanceItem, AssembleInput, ContextPackage, InstructionDelivery, TaskConstraints, TaskSpec

SERVICE_NAME = "msn.ai.v1.ContextService"
_GRPC = {"BAD_INPUT": "INVALID_ARGUMENT", "POLICY_DENY": "PERMISSION_DENIED", "BUDGET_EXHAUSTED": "RESOURCE_EXHAUSTED",
         "INTERNAL": "INTERNAL"}


def task_from_contract(c: Any) -> TaskSpec:
    return TaskSpec(
        task_id=c.task_id or "unknown", goal=c.goal,
        acceptance=[AcceptanceItem(ac_id=a.ac_id, statement=a.statement or f"GIVEN {a.given} WHEN {a.when} THEN {a.then}")
                    for a in c.acceptance],
        non_goals=list(c.non_goals),
        constraints=TaskConstraints(protected_paths=list(c.protected_paths), ownership_paths=list(c.ownership_paths),
                                    forbidden_actions=list(c.forbidden_actions)),
        risk_tier=RISK_FROM_PB.get(c.risk_tier), version=c.contract_hash or None)


def package_to_pb(pkg: ContextPackage, system: str, prefix: str) -> Any:
    slots = []
    for s in pkg.slots:
        framings = {i.framing for i in s.items}
        slots.append(ai_pb2.ContextSlot(
            name=s.slot, framing=next(iter(framings)) if len(framings) == 1 else ("mixed" if framings else ""),
            content="\n\n".join(i.text for i in s.items), tokens=s.tokens, source_refs=[i.source_ref for i in s.items]))
    ledger = []
    for e in pkg.fidelity_ledger:
        st = struct_pb2.Struct()
        json_format.ParseDict(e.model_dump(mode="json", exclude_none=True), st)
        ledger.append(st)
    return ai_pb2.ContextPackage(package_id=pkg.package_ref, digest=pkg.digest, slots=slots, fidelity_ledger=ledger,
                                 tokens=pkg.tokens, system=system, prefix=prefix)


class ContextServicer(ai_pb2_grpc.ContextServiceServicer):  # type: ignore[misc]
    def __init__(self, engine: ContextEngine, sources: ContextSources | None = None) -> None:
        self.engine = engine
        self.sources: ContextSources = sources or BuiltinContextSources()

    def Assemble(self, request: Any, context: Any) -> Any:
        try:
            c = request.contract
            scope = c.scope
            role = ROLE_FROM_PB.get(c.role) or ROLE_FROM_PB.get(scope.role)
            if role is None or not scope.tenant_id:
                raise ContextError("BAD_INPUT", "contract.role and contract.scope.tenant_id are required")
            agent_role = AgentRole(role)
            actor = MemoryActor(tenant_id=scope.tenant_id, project_id=scope.project_id or None,
                                principal=scope.principal or f"agent:{agent_role.value}", role=agent_role)
            contract = json_format.MessageToDict(c, preserving_proto_field_name=True)
            bundle = self.sources.collect(actor=actor, role=agent_role, contract=contract)
            profile = request.profile or c.context_profile or "standard"
            if profile not in ("lean", "standard", "deep"):
                raise ContextError("BAD_INPUT", f"unknown context profile '{profile}'")
            pkg = self.engine.assemble(AssembleInput(
                actor=actor, task_contract_ref=f"{c.task_id}@{c.contract_hash}" if c.contract_hash else c.task_id,
                agent_role=agent_role, context_profile=cast(ProfileName, profile),
                token_budget=request.token_budget or int(c.budget.tokens) or 16_000,
                adapter_instruction_delivery=InstructionDelivery(request.instruction_delivery or "per_turn"),
                task=task_from_contract(c), policy=bundle.policy, role=bundle.role, project=bundle.project,
                skills=bundle.skills, rules=bundle.rules, touched_paths=list(request.touched_paths),
                symbols=bundle.symbols, graph_seeds=bundle.graph_seeds, tool_results=bundle.tool_results,
                current_turn=bundle.current_turn, memory_profile_id=c.memory_profile or None, extra=bundle.extra))
            rendered = self.engine.render(pkg)
            return package_to_pb(pkg, rendered.system, rendered.prefix)
        except ContextBudgetError as e:
            context.set_trailing_metadata((("x-msn-error-code", e.code), ("x-msn-needed", str(e.needed)),
                                           ("x-msn-available", str(e.available))))
            context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, str(e))
        except ContextError as e:
            context.set_trailing_metadata((("x-msn-error-code", e.code),))
            context.abort(getattr(grpc.StatusCode, _GRPC.get(e.code, "INVALID_ARGUMENT")), str(e))
        except MemoryError as e:
            context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(e))
        except ValueError as e:
            context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(e))
        return None


def register(server: Any, deps: Any) -> Iterable[str]:
    """Mount ContextService. Uses `deps.context_engine` / `deps.context_sources` when present; otherwise builds an engine
    wired to `deps.memory_manager` (if any) through ManagerMemoryRetriever."""
    engine = getattr(deps, "context_engine", None)
    if engine is None:
        from .memory_adapter import ManagerMemoryRetriever

        manager = getattr(deps, "memory_manager", None)
        engine = ContextEngine(memory=ManagerMemoryRetriever(manager) if manager is not None else None,
                               code=getattr(deps, "code_provider", None), graph=getattr(deps, "graph_provider", None))
    ai_pb2_grpc.add_ContextServiceServicer_to_server(ContextServicer(engine, getattr(deps, "context_sources", None)), server)
    return [SERVICE_NAME]
