"""gRPC ContextService (api/proto/msn/ai/v1/ai.proto `Assemble`) and ContextInspectionService
(api/proto/msn/ai/v1/context_inspection.proto `Preview`, `ValidateTemplate`) over ContextEngine.

Every Assemble resolves the ACTIVE context template for (tenant, role, task type) — tenant override from
`ctx.templates`, else the default from `data/context-templates` — builds the package under it and persists a context
manifest (`ctx.manifests`). `register(server, deps)` mounts both services.
"""
from __future__ import annotations

import logging
from collections.abc import Iterable
from typing import Any, cast

import grpc  # type: ignore[import-untyped,unused-ignore]
from google.protobuf import json_format, struct_pb2  # type: ignore[import-untyped,unused-ignore]
from msn.ai.v1 import ai_pb2, ai_pb2_grpc  # type: ignore[import-untyped,unused-ignore]
from msn.ai.v1 import context_inspection_pb2 as ci_pb2  # type: ignore[import-untyped,unused-ignore]
from msn.ai.v1 import context_inspection_pb2_grpc as ci_pb2_grpc  # type: ignore[import-untyped,unused-ignore]

from msn_ai.core.vocabulary import RISK_FROM_PB, ROLE_FROM_PB, AgentRole
from msn_ai.memory.errors import MemoryError
from msn_ai.memory.types import MemoryActor

from .budget import ContextBudgetError, ContextError
from .engine import ContextEngine
from .manifest import ContextManifest, InMemoryManifestStore, ManifestKind, ManifestStore, build_manifest
from .profiles import ProfileName
from .sources import BuiltinContextSources, ContextSources
from .templates import (
    InMemoryTemplateStore,
    ResolvedTemplate,
    TemplateRegistry,
    load_default_templates,
    task_type_from,
    validate_template,
)
from .types import (
    AcceptanceItem,
    AssembleInput,
    ContextPackage,
    InstructionDelivery,
    TaskConstraints,
    TaskSpec,
    ToolResultInput,
)

log = logging.getLogger(__name__)
INSPECTION_SERVICE_NAME = "msn.ai.v1.ContextInspectionService"

SERVICE_NAME = "msn.ai.v1.ContextService"
_GRPC = {"BAD_INPUT": "INVALID_ARGUMENT", "POLICY_DENY": "PERMISSION_DENIED", "BUDGET_EXHAUSTED": "RESOURCE_EXHAUSTED",
         "INTERNAL": "INTERNAL", "PLATFORM_BLOCKED": "FAILED_PRECONDITION"}


def task_from_contract(c: Any) -> TaskSpec:
    return TaskSpec(
        task_id=c.task_id or "unknown", goal=c.goal,
        acceptance=[AcceptanceItem(ac_id=a.ac_id, statement=a.statement or f"GIVEN {a.given} WHEN {a.when} THEN {a.then}")
                    for a in c.acceptance],
        non_goals=list(c.non_goals),
        constraints=TaskConstraints(protected_paths=list(c.protected_paths), ownership_paths=list(c.ownership_paths),
                                    forbidden_actions=list(c.forbidden_actions)),
        risk_tier=RISK_FROM_PB.get(c.risk_tier), version=c.contract_hash or None)


#: hard cap on tool results accepted per Assemble (the cold digest bounds what reaches the package anyway)
MAX_TOOL_RESULTS = 500


def tool_results_from_pb(items: Any) -> list[ToolResultInput]:
    """`AssembleRequest.tool_results` → engine inputs. Tool output is DATA: trust is never taken from the caller (the
    engine frames it untrusted)."""
    out: list[ToolResultInput] = []
    for n, r in enumerate(list(items)[:MAX_TOOL_RESULTS]):
        out.append(ToolResultInput(call_id=r.call_id or f"call_{n}", capability=r.capability or "unknown",
                                   output=r.output, turn=max(0, int(r.turn)), ok=False if r.failed else None,
                                   evidence_ref=r.evidence_ref or None, summary=r.summary or None))
    return out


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


class ContextBuilder:
    """Shared by Assemble and Preview: contract → (template, package, manifest)."""

    def __init__(self, engine: ContextEngine, sources: ContextSources | None = None,
                 registry: TemplateRegistry | None = None, manifests: ManifestStore | None = None) -> None:
        self.engine = engine
        self.sources: ContextSources = sources or BuiltinContextSources()
        self.registry = registry
        self.manifests = manifests

    def build(self, c: Any, *, profile: str, token_budget: int, delivery: str, touched_paths: list[str],
              task_type: str | None, draft: ResolvedTemplate | None, kind: ManifestKind, run_id: str | None,
              requested_by: str | None, persist: bool, tool_results: list[ToolResultInput] | None = None,
              current_turn: int | None = None, memory_query: str | None = None) -> tuple[ContextPackage, ContextManifest]:
        scope = c.scope
        role = ROLE_FROM_PB.get(c.role) or ROLE_FROM_PB.get(scope.role)
        if role is None or not scope.tenant_id:
            raise ContextError("BAD_INPUT", "contract.role and contract.scope.tenant_id are required")
        agent_role = AgentRole(role)
        actor = MemoryActor(tenant_id=scope.tenant_id, project_id=scope.project_id or None,
                            principal=scope.principal or f"agent:{agent_role.value}", role=agent_role)
        tt = task_type_from(c.memory_profile or None, task_type)
        resolved = draft or (self.registry.resolve(scope.tenant_id, agent_role, tt) if self.registry else None)
        tpl = resolved.template if resolved else None
        profile = profile or c.context_profile or (tpl.profile if tpl else "standard")
        if profile not in ("lean", "standard", "deep"):
            raise ContextError("BAD_INPUT", f"unknown context profile '{profile}'")
        contract = json_format.MessageToDict(c, preserving_proto_field_name=True)
        bundle = self.sources.collect(actor=actor, role=agent_role, contract=contract)
        budget = token_budget or int(c.budget.tokens) or (tpl.token_budget if tpl else 16_000)
        tools = [*bundle.tool_results, *(tool_results or [])]
        turn = current_turn if current_turn else bundle.current_turn
        pkg = self.engine.assemble(AssembleInput(
            actor=actor, task_contract_ref=f"{c.task_id}@{c.contract_hash}" if c.contract_hash else c.task_id,
            agent_role=agent_role, context_profile=cast(ProfileName, profile), token_budget=budget,
            adapter_instruction_delivery=InstructionDelivery(delivery or "per_turn"),
            task=task_from_contract(c), policy=bundle.policy, role=bundle.role, project=bundle.project,
            skills=bundle.skills, rules=bundle.rules, touched_paths=touched_paths,
            symbols=bundle.symbols, graph_seeds=bundle.graph_seeds, tool_results=tools,
            current_turn=turn, memory_profile_id=c.memory_profile or None, extra=bundle.extra,
            # AssembleRequest.memory_query (harness: failure signature) overrides the goal-derived retrieval query
            memory_query=(memory_query or "").strip()[:2000] or None,
            template=tpl))
        manifest = build_manifest(
            pkg, manifest_id=self.engine.ids.next("cm"), tenant_id=scope.tenant_id, project_id=scope.project_id or None,
            task_id=c.task_id or "unknown", run_id=run_id or None, kind=kind, task_type=tt, resolved=resolved,
            created_by=requested_by or actor.principal)
        if persist and self.manifests is not None:
            try:
                self.manifests.save(manifest)
            except Exception as e:  # noqa: BLE001 - inspection must not block execution; the failure is logged loudly
                log.error("context manifest %s for task %s not persisted: %s", manifest.manifest_id, manifest.task_id, e)
        return pkg, manifest


def _abort(context: Any, e: Exception) -> None:
    if isinstance(e, ContextBudgetError):
        context.set_trailing_metadata((("x-msn-error-code", e.code), ("x-msn-needed", str(e.needed)),
                                       ("x-msn-available", str(e.available))))
        context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, str(e))
    if isinstance(e, ContextError):
        context.set_trailing_metadata((("x-msn-error-code", e.code),))
        context.abort(getattr(grpc.StatusCode, _GRPC.get(e.code, "INVALID_ARGUMENT")), str(e))
    context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(e))


def _metadata(context: Any, key: str) -> str | None:
    try:
        return next((v for k, v in (context.invocation_metadata() or ()) if k == key), None)
    except Exception:  # noqa: BLE001
        return None


class ContextServicer(ai_pb2_grpc.ContextServiceServicer):  # type: ignore[misc]
    def __init__(self, engine: ContextEngine, sources: ContextSources | None = None,
                 registry: TemplateRegistry | None = None, manifests: ManifestStore | None = None) -> None:
        self.builder = ContextBuilder(engine, sources, registry, manifests)
        self.engine = engine

    def Assemble(self, request: Any, context: Any) -> Any:
        try:
            pkg, _ = self.builder.build(
                request.contract, profile=request.profile, token_budget=request.token_budget,
                delivery=request.instruction_delivery, touched_paths=list(request.touched_paths), task_type=None,
                draft=None, kind="build", run_id=_metadata(context, "x-msn-run-id"), requested_by=None, persist=True,
                tool_results=tool_results_from_pb(request.tool_results),
                current_turn=int(request.current_turn) or None, memory_query=request.memory_query or None)
            self._record_skill_usage(request.contract, pkg)
            rendered = self.engine.render(pkg)
            return package_to_pb(pkg, rendered.system, rendered.prefix)
        except (ContextError, MemoryError, ValueError) as e:
            _abort(context, e)
        return None

    #: msn_ai.agents.marketplace.SkillUsageStore — "Most used" skills (set by `register`)
    usage: Any = None

    def _record_skill_usage(self, c: Any, pkg: Any) -> None:
        """A skill counts as used by an agent when its guidance was routed into the package. Best effort."""
        if self.usage is None:
            return
        try:
            from msn_ai.agents.marketplace import skill_ids_in_package

            ids = skill_ids_in_package(pkg)
            if ids:
                self.usage.record(c.scope.tenant_id, [(sid, "agent", pkg.agent_role.value) for sid in ids])
        except Exception as e:  # noqa: BLE001 - usage counters never block context assembly
            log.warning("skill usage not recorded: %s", e)


class ContextInspectionServicer(ci_pb2_grpc.ContextInspectionServiceServicer):  # type: ignore[misc]
    def __init__(self, builder: ContextBuilder) -> None:
        self.builder = builder

    def Preview(self, request: Any, context: Any) -> Any:
        try:
            draft: ResolvedTemplate | None = None
            if request.HasField("draft_template") and len(request.draft_template.fields):
                doc = json_format.MessageToDict(request.draft_template)
                tpl, errors = validate_template(_ints(doc))
                if tpl is None:
                    raise ContextError("BAD_INPUT", "draft template is invalid: " + "; ".join(errors[:10]))
                draft = ResolvedTemplate(template=tpl, source="draft")
            pkg, manifest = self.builder.build(
                request.contract, profile="", token_budget=request.token_budget, delivery=request.instruction_delivery,
                touched_paths=list(request.touched_paths), task_type=request.task_type or None, draft=draft,
                kind="preview", run_id=request.run_id or None, requested_by=request.requested_by or None,
                persist=request.persist)
            rendered = self.builder.engine.render(pkg)
            st = struct_pb2.Struct()
            json_format.ParseDict(manifest.model_dump(mode="json"), st)
            return ci_pb2.ContextPreview(manifest=st, package=package_to_pb(pkg, rendered.system, rendered.prefix))
        except (ContextError, MemoryError, ValueError) as e:
            _abort(context, e)
        return None

    def ValidateTemplate(self, request: Any, context: Any) -> Any:
        doc = json_format.MessageToDict(request.template)
        tpl, errors = validate_template(_ints(doc))
        out = ci_pb2.ValidateTemplateResponse(ok=tpl is not None, errors=errors)
        if tpl is not None:
            json_format.ParseDict(tpl.model_dump(mode="json"), out.template)
        return out


_INT_KEYS = frozenset({"version", "priority", "token_budget", "max_tokens", "max_items", "max_age_days", "max_turn_age"})


def _ints(v: Any, key: str | None = None) -> Any:
    """google.protobuf.Struct carries every number as a double: restore the integer fields of a template."""
    if isinstance(v, dict):
        return {k: _ints(x, k) for k, x in v.items()}
    if isinstance(v, list):
        return [_ints(x, key) for x in v]
    if key in _INT_KEYS and isinstance(v, float) and v.is_integer():
        return int(v)
    return v


def default_registry(deps: Any) -> TemplateRegistry:
    """Defaults from data/context-templates + tenant overrides from Postgres when the process has settings (the real
    service), else an in-memory override store (tests)."""
    defaults = load_default_templates()
    if getattr(deps, "settings", None) is not None:
        from .templates import PgTemplateStore

        return TemplateRegistry(defaults, PgTemplateStore())
    return TemplateRegistry(defaults, InMemoryTemplateStore())


def register(server: Any, deps: Any) -> Iterable[str]:
    """Mount ContextService + ContextInspectionService. Uses `deps.context_engine` / `deps.context_sources` /
    `deps.context_registry` / `deps.context_manifests` when present; otherwise builds an engine wired to
    `deps.memory_manager` (if any) through ManagerMemoryRetriever, the default template registry and a manifest store
    (Postgres when the process has settings, else in-memory). Without `deps.context_sources` the built-in sources are
    wrapped in `SkillContextSources` over `deps.skill_registry` (default: built-in skills only)."""
    engine = getattr(deps, "context_engine", None)
    if engine is None:
        from .memory_adapter import ManagerMemoryRetriever

        manager = getattr(deps, "memory_manager", None)
        engine = ContextEngine(memory=ManagerMemoryRetriever(manager) if manager is not None else None,
                               code=getattr(deps, "code_provider", None), graph=getattr(deps, "graph_provider", None),
                               knowledge=getattr(deps, "knowledge_provider", None)
                               or getattr(deps, "knowledge_retriever", None),
                               item_summarizer=getattr(deps, "context_summarizer", None))
    registry = getattr(deps, "context_registry", None) or default_registry(deps)
    manifests = getattr(deps, "context_manifests", None)
    if manifests is None:
        if getattr(deps, "settings", None) is not None:
            from .manifest import PgManifestStore

            manifests = PgManifestStore()
        else:
            manifests = InMemoryManifestStore()
    sources = getattr(deps, "context_sources", None)
    if sources is None:
        # Skills: the role's effective skills (built-in + tenant registry) feed the skills/references slots.
        from msn_ai.agents.skills import SkillContextSources, SkillRegistry

        skill_registry = getattr(deps, "skill_registry", None) or SkillRegistry()
        sources = SkillContextSources(BuiltinContextSources(), skill_registry,
                                      overlays=getattr(deps, "adoptions", None))
    builder = ContextBuilder(engine, sources, registry, manifests)
    servicer = ContextServicer(engine, sources, registry, manifests)
    servicer.builder = builder
    servicer.usage = getattr(deps, "skill_usage", None)
    ai_pb2_grpc.add_ContextServiceServicer_to_server(servicer, server)
    ci_pb2_grpc.add_ContextInspectionServiceServicer_to_server(ContextInspectionServicer(builder), server)
    return [SERVICE_NAME, INSPECTION_SERVICE_NAME]
