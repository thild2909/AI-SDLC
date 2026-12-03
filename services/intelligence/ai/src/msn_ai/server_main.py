"""AI service process entrypoint (integrator-owned): ONE gRPC server + the FastAPI admin/health HTTP app.

gRPC (MSN_GRPC_PORT, default 50051) mounts, with one shared `AiDeps`:
  IntelligenceService (product) · AgentGraphService (agents) · Decision Plane (in-process, no gRPC surface) ·
  MemoryService · ContextService · KnowledgeService · AttributionService · EvaluationService ·
  ArchitectureService (architecture: repo extractors + Architect drafting) · AdoptionService (Loop C adoptions)
HTTP (MSN_HTTP_PORT, default 8090): /healthz, /readyz and the memory/skills admin endpoints of docs/08 §9
(`msn_ai.http_api`).

Wiring (the "Real adapters to inject" of services/intelligence/ai/README.md):
  knowledge KnowledgeGraph ──► MemoryManager.graph (KgMemoryGraph) and ContextEngine.graph (KgContextGraph)
  knowledge CodeSearchIndex ─► ContextEngine.code (KgCodeProvider)
  memory store (failure domain) ─► attribution FailureMemory (MemoryFailureMemory)
  KnowledgeService ─► attribution SymbolIndex (KnowledgeSymbolIndex)
  HarnessService client ─► agents (RecordingHarness: retries a lost runner, records execution nodes in the KG)
"""
from __future__ import annotations

import contextvars
import logging
import os
import signal
import threading
import time
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

import grpc

from msn_ai.core.server import Registrar, build_server
from msn_ai.core.settings import Settings, get_settings

log = logging.getLogger("msn_ai")

_TENANT: contextvars.ContextVar[str] = contextvars.ContextVar("msn_ai_tenant", default="")
# agent role of the context being assembled (role × SDLC-domain least privilege for KG facts, migration 0050)
_ROLE: contextvars.ContextVar[str] = contextvars.ContextVar("msn_ai_role", default="")


# ====================================================================== adapters (knowledge → memory / context)
class KgMemoryGraph:
    """memory.ports.GraphProvider over the KG: seeds are subjects/components; neighbours are KG identity keys."""

    def __init__(self, kg: Any, max_nodes_per_seed: int = 5) -> None:
        self._kg = kg
        self._max = max_nodes_per_seed

    def neighbors(self, *, tenant_id: str, project_id: str | None, seeds: list[str], depth: int) -> list[Any]:
        from msn_ai.memory.ports import Neighbor

        out: dict[str, int] = {}
        try:
            for seed in seeds:
                starts = [n.node_id for n in self._kg.find(tenant_id, None, seed)[: self._max]]
                if not starts:
                    continue
                for h in self._kg.neighborhood(tenant_id, starts, None, "both", max(1, depth), None, None):
                    key = h.node.identity_key
                    out[key] = min(out.get(key, 99), int(h.depth))
        except Exception as exc:  # noqa: BLE001 - the graph is an optional retrieval signal
            log.warning("kg neighbours unavailable for memory retrieval: %s", exc)
            return []
        return [Neighbor(subject=k, distance=d) for k, d in sorted(out.items(), key=lambda x: (x[1], x[0]))]


class KgContextGraph:
    """context.types.GraphProvider over the KG. The context port is not tenant-bound, so the tenant of the request
    being assembled is taken from a context variable set by `TenantScopedContextEngine` (never from the node id)."""

    def __init__(self, kg: Any) -> None:
        self._kg = kg

    def neighbors(self, node_id: str, rels: list[str] | None, depth: int) -> list[Any]:
        from msn_ai.context.types import GraphFact
        from msn_ai.knowledge.graph import GraphProvider

        tenant = _TENANT.get()
        if not tenant:
            return []
        facts = GraphProvider(self._kg, tenant).neighbors(node_id, None, depth)
        return [GraphFact(text=f.text, from_id=f.from_id, rel=str(f.rel.value), to_id=f.to_id, depth=f.depth,
                          source=str(f.source.value)) for f in facts]


class KgCodeProvider:
    """context.types.CodeProvider over the knowledge RAG index (symbol-level chunks of indexed repositories)."""

    def __init__(self, knowledge: Any, k: int = 6) -> None:
        self._svc = knowledge
        self._k = k

    def snippets(self, *, paths: list[str], symbols: list[str], query: str | None, token_budget: int) -> list[Any]:
        from msn_ai.context.types import CodeSnippet

        tenant = _TENANT.get()
        q = " ".join([*(symbols or []), *(paths or []), query or ""]).strip()
        if not tenant or not q:
            return []
        try:
            hits = self._svc.search(tenant, q, self._k, [])
        except Exception as exc:  # noqa: BLE001 - nothing indexed for the tenant / index unavailable
            log.debug("code snippets unavailable: %s", exc)
            return []
        out = []
        for h in hits:
            if paths and not any(h.path.startswith(p.rstrip("*").rstrip("/")) for p in paths) and not symbols:
                continue
            out.append(CodeSnippet(path=h.path, start_line=max(1, h.start_line), end_line=max(1, h.end_line),
                                   text=h.text, symbol=h.symbol, score=float(h.score)))
        return out


class RoleScopedGraph:
    """GraphProvider decorator: drops KG facts whose SDLC domain the assembling agent role may not read
    (knowledge.role_domain_access; msn_ai.knowledge.kb.kg_filter). Without a role / access it passes through."""

    def __init__(self, inner: Any, access: Any) -> None:
        self._inner = inner
        self._access = access

    def neighbors(self, node_id: str, rels: list[str] | None, depth: int) -> list[Any]:
        from msn_ai.knowledge.kb.kg_filter import filter_facts

        facts = self._inner.neighbors(node_id, rels, depth)
        tenant, role = _TENANT.get(), _ROLE.get()
        if not tenant or not role or self._access is None:
            return list(facts)
        try:
            readable = self._access.readable(tenant, role)
        except Exception as exc:  # noqa: BLE001 - fail closed on classified facts, keep unclassified
            log.warning("role access lookup failed (%s/%s): %s", tenant, role, exc)
            readable = frozenset()
        return filter_facts(facts, readable)


def tenant_scoped_engine(engine_cls: type) -> type:
    class TenantScopedContextEngine(engine_cls):  # type: ignore[misc, valid-type]
        def assemble(self, i: Any) -> Any:
            tok = _TENANT.set(i.actor.tenant_id)
            rtok = _ROLE.set(str(getattr(i.agent_role, "value", i.agent_role) or ""))
            try:
                return super().assemble(i)
            finally:
                _ROLE.reset(rtok)
                _TENANT.reset(tok)

    return TenantScopedContextEngine


# ====================================================================== adapters (memory → verification)
class MemoryFailureMemory:
    """verification FailureMemory over the Memory Engine store: failure-domain memories (written by the
    `failure-signature@1` extractor at task end) matched by exact signature hash or token-set similarity."""

    def __init__(self, manager: Any, min_similarity: float = 0.5, scan_limit: int = 500) -> None:
        self._m = manager
        self._min = min_similarity
        self._scan = scan_limit

    def lookup(self, tenant_id: str, signature: str, signature_hash: str, limit: int) -> Sequence[Any]:
        from msn_ai.memory.store.types import UnitFilter
        from msn_ai.memory.types import LifecycleStatus, MemoryDomain
        from msn_ai.verification.signature import sha256, signature_similarity
        from msn_ai.verification.types import FailureClass, FailureMemoryHit

        try:
            rows = self._m.store.query(tenant_id, UnitFilter(
                domains=[MemoryDomain.FAILURE], limit=self._scan,
                statuses=[LifecycleStatus.OBSERVED, LifecycleStatus.VALIDATED, LifecycleStatus.APPROVED]))
        except Exception as exc:  # noqa: BLE001 - failure memory is advisory
            log.warning("failure memory lookup failed: %s", exc)
            return []
        scored = []
        for r in rows:
            content = r.content if isinstance(r.content, dict) else {}
            sig = str(content.get("signature") or r.cue or r.text)
            s = 1.0 if sha256(sig) == signature_hash else signature_similarity(sig, signature)
            if s >= self._min:
                cls_raw = str(content.get("class") or content.get("failure_class") or "")
                cls = FailureClass(cls_raw) if cls_raw in FailureClass.__members__ else None
                scored.append(FailureMemoryHit(r.memory_id, round(s, 3), cls, content.get("root_cause")))
        scored.sort(key=lambda h: (-h.similarity, h.memory_id))
        return scored[:limit]


# ====================================================================== harness client (agents)
class RecordingHarness:
    """HarnessGateway decorator used by FeatureGraph nodes.

    * `await_outcome` survives a lost / restarting harness-runner: UNAVAILABLE is retried (the session is durable in
      Postgres and is adopted by the restarted runner) for up to `retry_window_s`.
    * Every outcome is recorded in the execution evidence graph (work_item ─SPAWNS→ task ─SPAWNS→ agent_run
      ─YIELDS→ evidence / code_change, ─CAUSED→ failure) and anchored to the requirement nodes of the approved spec
      (task ─implements|tests→ requirement) via `knowledge.execution.ExecutionRecorder` — best effort, never fails
      the node.
    """

    def __init__(self, inner: Any, knowledge: Any | None, retry_window_s: float = 600.0, sleep_s: float = 2.0) -> None:
        self._h = inner
        self._k = knowledge
        self._window = retry_window_s
        self._sleep = sleep_s
        self._contracts: dict[str, Any] = {}
        self._lock = threading.Lock()

    def _retry(self, fn: Callable[[], Any]) -> Any:
        deadline = time.monotonic() + self._window
        while True:
            try:
                return fn()
            except grpc.RpcError as exc:
                code = exc.code() if hasattr(exc, "code") else None
                if code not in (grpc.StatusCode.UNAVAILABLE,) or time.monotonic() > deadline:
                    raise
                log.warning("harness unavailable (%s); retrying", exc.details() if hasattr(exc, "details") else exc)
                time.sleep(self._sleep)

    def start_task(self, req: Any) -> Any:
        s = self._retry(lambda: self._h.start_task(req))
        with self._lock:
            self._contracts[s.session_id] = req.contract
        return s

    def resume(self, req: Any) -> Any:
        return self._retry(lambda: self._h.resume(req))

    def await_outcome(self, ref: Any) -> Any:
        out = self._retry(lambda: self._h.await_outcome(ref))
        with self._lock:
            contract = self._contracts.get(ref.session_id)
        if self._k is not None and contract is not None:
            try:
                self.record(ref.tenant_id, contract, ref.session_id, out)
            except Exception as exc:  # noqa: BLE001 - KG recording is best effort
                log.warning("kg execution record failed: %s", exc)
        return out

    def record(self, tenant_id: str, contract: Any, session_id: str, out: Any) -> dict[str, int]:
        from msn_ai.knowledge.execution import ExecutionRecorder

        return ExecutionRecorder(self._k).record_outcome(tenant_id, contract, session_id, out)


class GraphVerdictRecorder:
    """FeatureGraph `on_verdict` hook: gate verdicts → execution graph (a passed VERIFIER task satisfies its
    requirements). Best effort: a KG failure never changes the graph's decision."""

    def __init__(self, knowledge: Any) -> None:
        self._k = knowledge

    def __call__(self, state: Any, task: Any, rec: dict[str, Any], verdict: dict[str, Any]) -> None:
        from msn_ai.knowledge.execution import ExecutionRecorder

        try:
            ExecutionRecorder(self._k).record_verdict(
                state["tenant_id"], project_id=state.get("project_id") or None,
                task_id=str(rec.get("platform_task_id") or task.id), role=task.role,
                session_id=str(rec.get("session_id") or ""), attempt=int(rec.get("attempt") or 0),
                verdict=str(verdict.get("verdict")), spec_id=str(state.get("spec_id") or ""),
                acceptance_refs=list(task.acceptance_refs), failures=[str(f) for f in verdict.get("failures") or []],
                gate_summary_hash=str(verdict.get("gate_summary_hash") or ""))
        except Exception as exc:  # noqa: BLE001 - KG recording is best effort
            log.warning("kg verdict record failed: %s", exc)


# ====================================================================== deps
@dataclass
class AiDeps:
    """Shared dependency object handed to every `register(server, deps)`; attribute names follow each subpackage's
    documented `deps` contract (see services/intelligence/ai/README.md)."""

    settings: Settings
    knowledge: Any = None          # msn_ai.knowledge.grpc_service.KnowledgeDeps
    memory_manager: Any = None     # msn_ai.memory.MemoryManager
    graph_provider: Any = None     # context GraphProvider
    code_provider: Any = None      # context CodeProvider
    context_engine: Any = None     # context ContextEngine (tenant-scoped)
    attribution: Any = None        # msn_ai.verification.grpc_service.AttributionDeps
    harness: Any = None            # agents HarnessGateway
    checkpointer: Any = None
    decision_plane: Any = None
    graph_config: Any = None       # agents GraphConfig (builder/verifier adapters: MSN_AGENT_*_ADAPTER)
    verdict_recorder: Any = None   # agents GraphDeps.on_verdict (gate verdicts → execution graph, GraphVerdictRecorder)
    graph_wait: bool = False
    skill_registry: Any = None     # msn_ai.agents.skills.SkillRegistry (context skills + /v1/skills admin API)
    skill_usage: Any = None        # msn_ai.agents.marketplace.SkillUsageStore ("Most used" skills)
    marketplaces: Any = None       # msn_ai.agents.marketplace.MarketplaceService (/v1/marketplaces*)
    event_sink: Any = None         # msn_ai.core.events.EventSink (platform EventService.Append | log)
    loop_c_admin: Any = None       # msn_ai.evaluation.admin.LoopCAdmin (/v1/loop-c admin API)
    # ---- Knowledge Infrastructure (docs/modules/knowledge.md; msn_ai.knowledge.kb.http.mount_knowledge)
    knowledge_items: Any = None      # KnowledgeItemStore
    knowledge_access: Any = None     # RoleDomainAccess (role × SDLC domain)
    knowledge_sources: Any = None    # SourceStore (documents → chunks)
    knowledge_ingestor: Any = None   # DocumentIngestor
    knowledge_retriever: Any = None  # KnowledgeRetriever (context KnowledgeProvider)
    # ---- Learning Knowledge (msn_ai.learning.http.mount_learning)
    loop_c: Any = None               # msn_ai.evaluation.loop_c.LoopC
    attribution_store: Any = None    # verification AttributionStore
    llm: Any = None                  # LLMClient for the lesson proposer (FakeLLM in tests)
    review_agent: Any = None         # msn_ai.review.CodeReviewAgent (org policy + ADR conformance)
    # ---- Loop C adoptions → runtime (msn_ai.learning.adopted; AdoptionService gRPC, GET /v1/loop-c/active)
    adoptions: Any = None            # LoopCAdoptions (skill / prompt / memory profile / router weights overlays)
    working_memory: Any = None       # msn_ai.memory.working.WorkingMemory (MemoryService *Working RPCs)
    context_summarizer: Any = None   # msn_ai.context.summarize.LlmItemSummarizer (MSN_CONTEXT_LLM_SUMMARIZE)
    extra: dict[str, Any] = field(default_factory=dict)


def _embedders(s: Settings) -> tuple[Any, Any]:
    """(memory embedder, knowledge embedder). MSN_EMBEDDING_MODE=hashing|gateway (default: hashing when
    MSN_LLM_MODE=fake, else gateway). The knowledge (RAG) side can be overridden with MSN_RAG_EMBEDDER; in gateway
    mode it wraps the memory plane's GatewayEmbedder (knowledge.rag.embedder.embedder_from_settings)."""
    from msn_ai.knowledge.rag.embedder import embedder_from_settings
    from msn_ai.memory.embedding import GatewayEmbedder, HashingEmbedder

    mode = (os.environ.get("MSN_EMBEDDING_MODE") or ("hashing" if s.llm_mode == "fake" else "gateway")).lower()
    kg_emb = embedder_from_settings(s, s.rag_embedder or mode)
    if mode == "hashing":
        return HashingEmbedder(s.embedding_dim), kg_emb
    return GatewayEmbedder(s), kg_emb


def memory_scanner(s: Settings) -> Any:
    """Memory admission scanner: the Rust guard (`ScanSecrets`) when `MSN_GUARD_ADDR` is set, with the pure-Python
    scanner as per-call fallback on any RPC failure (admission never proceeds unscanned); PythonScanner otherwise."""
    from msn_ai.memory.governance.scanners import GuardScanner, PythonScanner

    return GuardScanner(s.guard_addr) if s.guard_addr.strip() else PythonScanner()


def build_deps(settings: Settings | None = None, *, kg_store: Any = None, memory_store: Any = None,
               harness: Any = None, checkpointer: Any = None) -> AiDeps:
    from msn_ai.context.engine import ContextEngine
    from msn_ai.context.memory_adapter import ManagerMemoryRetriever
    from msn_ai.core.llm import default_llm
    from msn_ai.knowledge.graph import KnowledgeGraph
    from msn_ai.knowledge.grpc_service import KnowledgeDeps
    from msn_ai.knowledge.rag.index import CodeSearchIndex
    from msn_ai.knowledge.service import KnowledgeService
    from msn_ai.memory.extractors import DEFAULT_EXTRACTOR_IDS
    from msn_ai.memory.manager import MemoryManager
    from msn_ai.verification.adapters import KnowledgeSymbolIndex
    from msn_ai.verification.engine import EngineDeps, FailureAttributionEngine
    from msn_ai.verification.grpc_service import AttributionDeps
    from msn_ai.verification.judge import LlmClosedQuestionJudge
    from msn_ai.verification.service import FailureAttributionService

    s = settings or get_settings()
    mem_emb, kg_emb = _embedders(s)

    # ---- knowledge (PostgreSQL schema kg; MSN_KG_STORE=memory for a process-local graph)
    if kg_store is None:
        if os.environ.get("MSN_KG_STORE", "postgres").lower() == "memory":
            from msn_ai.knowledge.memory_store import InMemoryKgStore
            kg_store = InMemoryKgStore()
        else:
            from msn_ai.knowledge.pg_store import PgKgStore
            kg_store = PgKgStore()  # shared pool from msn_ai.core.db (MSN_DATABASE_URL)
    kg = KnowledgeGraph(kg_store)
    # ---- Knowledge Infrastructure: items / sources / role access / retriever (Postgres knowledge.*, migration 0050)
    from msn_ai.knowledge.kb.http import in_memory_components, postgres_components
    from msn_ai.knowledge.rag.rerank import reranker_from_settings  # MSN_RAG_RERANK_MODE=off|rule|model
    kb_pg = os.environ.get("MSN_KNOWLEDGE_STORE", "memory" if memory_store is not None else "postgres") == "postgres"
    kb = postgres_components() if kb_pg else in_memory_components()
    code_store: Any = None
    if kb_pg and os.environ.get("MSN_KG_STORE", "postgres").lower() != "memory":
        from msn_ai.knowledge.kb.code_store import PgCodeChunkStore
        code_store = PgCodeChunkStore()  # code index survives restarts (knowledge.code_chunks)
    knowledge = KnowledgeService(kg, CodeSearchIndex(kg_emb, store=code_store), reranker=reranker_from_settings(s),
                                 relevance_threshold=s.rag_relevance_threshold,
                                 min_term_coverage=s.rag_min_term_coverage)

    # ---- memory (Postgres + Redis invalidation; KG neighbours as a retrieval signal)
    invalidators: list[Any] = []
    postgres_memory = memory_store is None  # "Postgres configured" for this process (judgments / Loop C stores too)
    if memory_store is None:
        from msn_ai.memory.cache import RedisMemoryCache
        from msn_ai.memory.store.pg_store import PgMemoryStore
        memory_store = PgMemoryStore()
        invalidators.append(RedisMemoryCache(url=s.redis_url))
    # ---- Loop C (built before its consumers: adopted payloads overlay skills / prompts / memory profiles)
    from msn_ai.evaluation.admin import LoopCAdmin, build_loop_c
    from msn_ai.learning.adopted import LoopCAdoptions
    loop_store: Any = None
    if not postgres_memory:
        from msn_ai.evaluation.loop_c import InMemoryLoopCStore
        loop_store = InMemoryLoopCStore()
    loop_c = build_loop_c(s, store=loop_store)
    adoptions = LoopCAdoptions(loop_c, ttl_s=s.loop_c_overlay_ttl_sec)
    # memory: authoritative-source verifier over the knowledge items (ADR / spec revalidation) + adopted profiles
    from msn_ai.memory.source_verifier import KnowledgeItemSourceVerifier, SourceChangeNotifier
    from msn_ai.memory.working import WorkingMemory
    manager = MemoryManager(memory_store, embedder=mem_emb, invalidators=invalidators,
                            rule_extractors=DEFAULT_EXTRACTOR_IDS, graph=KgMemoryGraph(kg),
                            scanner=memory_scanner(s), verifier=KnowledgeItemSourceVerifier(kb.items),
                            profile_overlay=adoptions.memory_profile)
    working = WorkingMemory(manager, invalidators[0] if invalidators else None)  # per-run scratch (Redis + Postgres)

    # ---- context (tenant-scoped engine with KG graph + code providers + SDLC knowledge; optional LLM compression)
    from msn_ai.context.summarize import summarizer_from_settings
    summarizer = summarizer_from_settings(s)
    graph_provider, code_provider = RoleScopedGraph(KgContextGraph(kg), kb.access), KgCodeProvider(knowledge)
    engine = tenant_scoped_engine(ContextEngine)(memory=ManagerMemoryRetriever(manager), code=code_provider,
                                                 graph=graph_provider, knowledge=kb.retriever,
                                                 injection_threshold=s.injection_threshold,
                                                 item_summarizer=summarizer)

    # ---- verification (failure memory from the memory store, symbols from the code index)
    from msn_ai.verification.store import PgAttributionStore
    att_engine = FailureAttributionEngine(EngineDeps(
        symbols=KnowledgeSymbolIndex(knowledge), memory=MemoryFailureMemory(manager),
        judge=LlmClosedQuestionJudge(default_llm(s), samples=s.judge_self_consistency_k), judge_mode="shadow"))
    att_store = PgAttributionStore()
    attribution = AttributionDeps(FailureAttributionService(att_engine, att_store))

    # ---- agents: harness client (retrying + KG recording)
    if harness is None:
        from msn_ai.agents.harness import GrpcHarness
        harness = GrpcHarness(grpc.insecure_channel(s.harness_addr))
    retry = float(os.environ.get("MSN_HARNESS_RETRY_WINDOW_SEC", "600"))
    from msn_ai.agents.graph import GraphConfig, parse_role_adapters
    graph_config = GraphConfig(builder_adapter=os.environ.get("MSN_AGENT_BUILDER_ADAPTER", "claude-code"),
                               verifier_adapter=os.environ.get("MSN_AGENT_VERIFIER_ADAPTER", "codex"),
                               role_adapters=parse_role_adapters(os.environ.get("MSN_AGENT_ROLE_ADAPTERS", "")))
    # ---- skills: built-in agents/skills + tenant versions / role bindings (Postgres agents.*, migration 0023)
    from msn_ai.agents.skills import InMemorySkillStore, PgSkillStore, SkillRegistry, loop_c_adoption_check
    skill_store: Any = (InMemorySkillStore() if os.environ.get("MSN_SKILL_STORE", "postgres").lower() == "memory"
                        else PgSkillStore())
    # learned skills activate only after a Loop C adoption; adopted Lessons append to the skills agents receive
    skills = SkillRegistry(skill_store, four_eyes=os.environ.get("MSN_ENV", "local") not in ("local", "dev", "test"),
                           adoption_check=loop_c_adoption_check(loop_c), overlays=adoptions,
                           # agents/roles/*.json required_skills (the Superpowers skills of the coding agents) are
                           # mandatory: a coding task does not start while one is not active. MSN_REQUIRED_SKILLS=off
                           # only for environments without the plugin imported.
                           enforce_required=os.environ.get("MSN_REQUIRED_SKILLS", "on").lower() != "off")
    from msn_ai.agents.marketplace import (
        GitHubSource,
        InMemoryMarketplaceStore,
        InMemorySkillUsageStore,
        MarketplaceService,
        PgMarketplaceStore,
        PgSkillUsageStore,
    )
    in_memory = os.environ.get("MSN_SKILL_STORE", "postgres").lower() == "memory"
    skill_usage: Any = InMemorySkillUsageStore() if in_memory else PgSkillUsageStore()
    gh_token = os.environ.get("MSN_MARKETPLACE_GITHUB_TOKEN") or None
    marketplaces = MarketplaceService(InMemoryMarketplaceStore() if in_memory else PgMarketplaceStore(), skills,
                                      source=lambda: GitHubSource(token=gh_token))
    # ---- decision plane (ONE per process, shared by product + agents) / events / Loop C admin
    plane = decision_plane(s, postgres=postgres_memory)
    from msn_ai.core.events import default_event_sink
    events = default_event_sink(s)
    # ---- code review: organization policy (tech stack / licenses) + accepted-ADR conformance from knowledge.items
    from msn_ai.review import CodeReviewAgent, PgPolicySource
    from msn_ai.review.diff import GrpcGuard
    from msn_ai.review.iac import ExternalScanners
    review_agent = CodeReviewAgent(default_llm(s), GrpcGuard(s.guard_addr), iac_external=ExternalScanners.detect(),
                                   policy_source=PgPolicySource(ttl_s=60) if kb_pg else None)
    return AiDeps(settings=s, knowledge=KnowledgeDeps(knowledge), memory_manager=manager, graph_config=graph_config,
                  graph_provider=graph_provider, code_provider=code_provider, context_engine=engine,
                  attribution=attribution, harness=RecordingHarness(harness, knowledge, retry_window_s=retry),
                  checkpointer=checkpointer, skill_registry=skills, skill_usage=skill_usage, marketplaces=marketplaces,
                  verdict_recorder=GraphVerdictRecorder(knowledge), decision_plane=plane, event_sink=events,
                  loop_c_admin=LoopCAdmin(loop_c, events), loop_c=loop_c, attribution_store=att_store,
                  llm=default_llm(s), review_agent=review_agent,
                  # knowledge writes (approve / supersede / retire / new version) revalidate citing memories
                  knowledge_items=SourceChangeNotifier(kb.items, manager), knowledge_access=kb.access,
                  knowledge_sources=kb.sources, knowledge_ingestor=kb.ingestor, knowledge_retriever=kb.retriever,
                  adoptions=adoptions, working_memory=working, context_summarizer=summarizer)


def decision_plane(s: Settings, *, postgres: bool, model: Any = None) -> Any:
    """The process Decision Plane: PgJudgmentStore when Postgres is configured (MSN_DECISION_STORE overrides), an
    LLMClosedQuestionModel over the Model Gateway unless MSN_LLM_MODE=fake, modes from MSN_DECISION_MODES (unlisted
    points: shadow with a model, else off)."""
    from msn_ai.core.llm import default_llm
    from msn_ai.decision import InMemoryJudgmentStore, LLMClosedQuestionModel, PgJudgmentStore, build_decision_plane
    from msn_ai.decision.wiring import describe

    kind = (s.decision_store or ("postgres" if postgres else "memory")).lower()
    store: Any = PgJudgmentStore() if kind == "postgres" else InMemoryJudgmentStore()
    if model is None and s.llm_mode != "fake":
        model = LLMClosedQuestionModel(default_llm(s), tier=s.decision_model_tier, tenant_id=s.llm_service_tenant)
    plane = build_decision_plane(store=store, model=model, modes=s.decision_modes,
                                 model_timeout_sec=s.decision_model_timeout_sec)
    log.info("decision plane: store=%s model=%s modes=%s", kind, "gateway" if model else "none", describe(plane))
    return plane


def registrars() -> list[Registrar]:
    from msn_ai import agents, decision, product
    from msn_ai.architecture import grpc_service as architecture_grpc
    from msn_ai.context import grpc_service as context_grpc
    from msn_ai.evaluation import grpc_service as evaluation_grpc
    from msn_ai.knowledge import grpc_service as knowledge_grpc
    from msn_ai.learning import adoption_grpc
    from msn_ai.memory import grpc_service as memory_grpc
    from msn_ai.review import grpc_service as review_grpc
    from msn_ai.verification import grpc_service as verification_grpc

    return [product.register, agents.register, decision.register, memory_grpc.register, context_grpc.register,
            knowledge_grpc.register, verification_grpc.register, evaluation_grpc.register,
            architecture_grpc.register, review_grpc.register, adoption_grpc.register]


@dataclass
class Running:
    server: grpc.Server
    port: int
    deps: AiDeps
    http: Any = None
    http_port: int = 0
    sweeper: Any = None  # msn_ai.memory.maintenance.MemorySweeper (None when disabled)

    def stop(self, grace: float = 5.0) -> None:
        if self.sweeper is not None:
            self.sweeper.stop()
        if self.http is not None:
            self.http.should_exit = True
        self.server.stop(grace).wait(grace + 1)
        from msn_ai.core.telemetry import shutdown_tracing

        shutdown_tracing()  # flush pending spans (no-op when tracing is off)


def start_memory_sweeper(s: Settings, d: AiDeps) -> Any:
    """Per-tenant periodic MemoryManager.sweep() (MSN_MEMORY_SWEEP_INTERVAL_SEC, default 1 h; 0 or MSN_ENV=test ⇒ off)."""
    if s.memory_sweep_interval_sec <= 0 or s.env == "test" or d.memory_manager is None:
        return None
    from msn_ai.memory.maintenance import FlagPolicy, MemorySweeper

    flag = FlagPolicy(enabled=s.learning_flag_ineffective, min_injections=s.learning_flag_min_injections,
                      max_uplift=s.learning_flag_max_uplift)  # learning effectiveness → dispute (shadow) per sweep
    return MemorySweeper(d.memory_manager, s.memory_sweep_interval_sec, flag=flag).start()


def start(settings: Settings | None = None, *, deps: AiDeps | None = None, grpc_port: int | None = None,
          http_port: int | None = None, regs: Iterable[Registrar] | None = None) -> Running:
    """Build + start the gRPC server (and the HTTP app unless http_port < 0). Port 0 = ephemeral."""
    s = settings or get_settings()
    # OpenTelemetry (only when OTEL_EXPORTER_OTLP_ENDPOINT is set): before deps/servers so the gRPC server, the
    # sibling-service channels and httpx (LiteLLM → Model Gateway) are instrumented
    from msn_ai.core.telemetry import init_tracing

    init_tracing("msn-ai")
    d = deps or build_deps(s)
    server, port = build_server(list(regs or registrars()), d, s.grpc_port if grpc_port is None else grpc_port,
                                return_port=True)
    server.start()
    run = Running(server=server, port=port, deps=d)
    hp = s.http_port if http_port is None else http_port
    if hp >= 0:
        from msn_ai.http_api import serve_in_thread
        run.http, run.http_port = serve_in_thread(d, hp)
    run.sweeper = start_memory_sweeper(s, d)
    log.info("msn-ai serving gRPC :%d http :%d (llm_mode=%s)", port, run.http_port, s.llm_mode)
    return run


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=os.environ.get("MSN_LOG_LEVEL", "INFO").upper(),
                        format="%(asctime)s %(levelname)s %(name)s %(message)s")
    run = start()
    stop = threading.Event()

    def _sig(*_: Any) -> None:
        stop.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, _sig)
        except (ValueError, OSError):  # pragma: no cover - non-main thread / unsupported on platform
            pass
    while not stop.wait(1.0):
        pass
    log.info("msn-ai shutting down")
    run.stop()
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
