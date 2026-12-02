"""Retrieval Engine (docs/07 §7): profile → hard access filter → multi-strategy candidate generation
(exact · BM25 · vector · temporal · graph · procedural) → hybrid ranking → stale/authoritative check → conflict
detection & resolution → per-domain k → abstention → token budget → nonce envelopes → shadow/inject usage log."""
from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol

from msn_ai.core.telemetry import trace_memory_retrieve
from msn_ai.core.vocabulary import AgentRole, Trust

from .embedding import Embedder, cosine
from .errors import MemoryError
from .governance.injection import EnvelopeInput, detect_instruction_like, envelope_nonce, estimate_tokens, wrap_envelope
from .ids import Clock, IdGenerator, hash_object, ms, to_iso
from .lifecycle import INJECTABLE_STATUSES
from .ports import AuthoritativeSourceVerifier, GraphProvider
from .profiles import ProfileRegistry, RequirementProfile
from .ranking import (
    TASK_TYPE_WEIGHTS,
    applicability_score,
    authority_score,
    combine,
    evidence_score,
    normalize_subject,
    temporal_score,
)
from .store.memory_store import row_index_text
from .store.types import (
    Audit,
    MemoryRow,
    MemoryStore,
    ProjectVisible,
    RecordRetrieval,
    RetrievalRecord,
    RetrievalStats,
    StoreOp,
    Touch,
    UnitFilter,
    UsageRecord,
)
from .text import Bm25Index, term_coverage, tokenize
from .types import (
    Classification,
    Conflict,
    LifecycleStatus,
    MemoryActor,
    MemoryDomain,
    MemoryForm,
    MemoryScope,
    MemoryUnit,
    RetrievalMode,
    RetrievedMemory,
    RetrieveQuery,
    RetrieveResult,
    ScoreComponents,
    StaleItem,
    UnknownItem,
)

CLASSIFICATION_RANK: dict[Classification, int] = {Classification.PUBLIC: 0, Classification.INTERNAL: 1,
                                                  Classification.CONFIDENTIAL: 2, Classification.RESTRICTED: 3}

#: Highest classification each role may read. `restricted` additionally requires a ZDR model provider.
DEFAULT_ROLE_CLEARANCE: dict[AgentRole, Classification] = {
    AgentRole.PRODUCT: Classification.CONFIDENTIAL, AgentRole.BA: Classification.CONFIDENTIAL,
    AgentRole.ARCHITECT: Classification.CONFIDENTIAL, AgentRole.PLANNER: Classification.CONFIDENTIAL,
    AgentRole.DEVELOPER: Classification.CONFIDENTIAL, AgentRole.QA: Classification.CONFIDENTIAL,
    AgentRole.SECURITY: Classification.RESTRICTED, AgentRole.DEVOPS: Classification.CONFIDENTIAL,
    AgentRole.REVIEWER: Classification.CONFIDENTIAL, AgentRole.VERIFIER: Classification.CONFIDENTIAL,
    AgentRole.DOCS: Classification.INTERNAL, AgentRole.RELEASE: Classification.CONFIDENTIAL,
    AgentRole.ORCHESTRATOR: Classification.CONFIDENTIAL, AgentRole.DESIGNER: Classification.CONFIDENTIAL,
    AgentRole.DATABASE: Classification.CONFIDENTIAL, AgentRole.FRONTEND: Classification.CONFIDENTIAL,
    AgentRole.BACKEND: Classification.CONFIDENTIAL, AgentRole.MONITORING: Classification.CONFIDENTIAL,
    AgentRole.AI_ENGINEER: Classification.CONFIDENTIAL, AgentRole.INTEGRATION: Classification.CONFIDENTIAL,
    AgentRole.COMPLIANCE: Classification.RESTRICTED, AgentRole.TEST_PLANNER: Classification.CONFIDENTIAL,
    AgentRole.ESTIMATOR: Classification.INTERNAL, AgentRole.SUPERVISOR: Classification.CONFIDENTIAL,
}

SEARCH_LIMIT = 50


class EngineActions(Protocol):
    """Side effects the engine needs from the manager (conflict resolution, stale invalidation)."""

    def resolve_winner(self, actor: MemoryActor, winner: MemoryRow, losers: list[MemoryRow],
                       evidence_id: str | None) -> MemoryRow: ...

    def mark_contradicted(self, actor: MemoryActor, rows: list[MemoryRow], subject: str) -> None: ...

    def invalidate_stale(self, actor: MemoryActor, row: MemoryRow, detail: str, evidence_id: str | None) -> None: ...

    def to_unit(self, row: MemoryRow) -> MemoryUnit: ...

    def audit_op(self, actor: MemoryActor, action: str, memory_ids: list[str], reason: str,
                 detail: dict[str, Any] | None = None) -> Audit: ...


@dataclass
class RetrievalDeps:
    store: MemoryStore
    profiles: ProfileRegistry
    embedder: Embedder
    clock: Clock
    ids: IdGenerator
    actions: EngineActions
    verifier: AuthoritativeSourceVerifier | None = None
    graph: GraphProvider | None = None
    verify_on_retrieve: bool = True
    role_clearance: dict[AgentRole, Classification] = field(default_factory=lambda: dict(DEFAULT_ROLE_CLEARANCE))
    envelope_secret: str = ""
    #: (tenant, profile name) → Loop C-adopted profile (exact ids of adopted versions resolve through it)
    profile_overlay: Callable[[str, str], RequirementProfile | None] | None = None


@dataclass
class _Entry:
    row: MemoryRow
    strategies: set[str] = field(default_factory=set)
    exact: bool = False
    vector_score: float | None = None
    graph_score: float | None = None
    components: ScoreComponents | None = None
    score: float = 0.0


def components_of(row: MemoryRow) -> list[str]:
    out: dict[str, None] = {}
    c = row.content
    if isinstance(c, dict) and isinstance(c.get("components"), list):
        for x in c["components"]:
            if isinstance(x, str):
                out[x] = None
    first = row.subject.replace(":", ".").replace("/", ".").split(".")[0]
    if first:
        out[first] = None
    return list(out)


def _r4(x: float) -> float:
    return round(x * 1e4) / 1e4


def _sort_key(e: _Entry) -> tuple[float, str]:
    return (-e.score, e.row.memory_id)


class RetrievalEngine:
    def __init__(self, deps: RetrievalDeps) -> None:
        self.d = deps

    def profile_for(self, tenant_id: str, profile_id: str) -> RequirementProfile:
        """Registry profile, or — for an exact id the registry does not know — the tenant's Loop C-adopted version of
        that name when its id matches exactly (adopted profiles exist only per tenant)."""
        try:
            return self.d.profiles.get(profile_id)
        except MemoryError as e:
            name, _, version = profile_id.partition("@")
            if self.d.profile_overlay is None or not version:
                raise
            adopted = self.d.profile_overlay(tenant_id, name)
            if adopted is None or adopted.profile_id != profile_id:
                raise e from None
            return adopted

    @trace_memory_retrieve
    def retrieve(self, q: RetrieveQuery) -> RetrieveResult:
        d = self.d
        store, actions = d.store, d.actions
        actor = q.actor
        profile = self.profile_for(actor.tenant_id, q.profile_id)
        if profile.role != actor.role:
            raise MemoryError("FORBIDDEN", f"Profile {profile.profile_id} is for role '{profile.role.value}', actor role "
                                           f"is '{actor.role.value}'")
        if q.token_budget < 0:
            raise MemoryError("INVALID_INPUT", "token_budget must be a non-negative number")
        now = to_iso(d.clock.now())
        temporal = q.as_of is not None
        as_of = q.as_of or now
        retrieval_id = d.ids.next("ret")
        memory_budget = int(q.token_budget * profile.token_budget_share)
        weights = TASK_TYPE_WEIGHTS.get(q.task_type or "") or profile.ranking_weights

        quota_forms = [fq.form for fq in profile.form_quotas if fq.form != MemoryForm.WORKING]
        forms: list[MemoryForm] = [f for f in dict.fromkeys([*profile.forms, *quota_forms]) if f != MemoryForm.WORKING]
        slot_domains = {s.domain for s in profile.domains}

        def inject_statuses_for(domain: MemoryDomain) -> Sequence[LifecycleStatus]:
            for s in profile.domains:
                if s.domain == domain and s.status_in is not None:
                    return s.status_in
            return INJECTABLE_STATUSES

        shadow_statuses = [LifecycleStatus.CANDIDATE, LifecycleStatus.OBSERVED] \
            if profile.include_candidates_in_shadow else []
        statuses = list(dict.fromkeys([
            *(st for s in profile.domains for st in (s.status_in or INJECTABLE_STATUSES)), *INJECTABLE_STATUSES,
            *shadow_statuses, *([LifecycleStatus.SUPERSEDED] if temporal else []),
        ]))
        base = UnitFilter(project=ProjectVisible(actor.project_id), forms=forms, statuses=statuses, valid_at=as_of)

        # ------------------------------------------------------------ candidate generation
        query_text = (q.query or "").strip()
        query_tokens = tokenize(query_text)
        has_query = bool(query_tokens)
        subjects = list(dict.fromkeys([*(q.subjects or []), *([query_text] if query_text else [])]))
        has_exact_intent = bool(q.subjects)
        pool: dict[str, _Entry] = {}

        def add_row(row: MemoryRow, s: str) -> _Entry:
            e = pool.get(row.memory_id)
            if e is None:
                e = pool[row.memory_id] = _Entry(row=row)
            e.strategies.add(s)
            if temporal:
                e.strategies.add("temporal")
            return e

        pending: dict[str, list[tuple[str, float | None]]] = {}

        def want(mid: str, s: str, score: float | None = None) -> None:
            pending.setdefault(mid, []).append((s, score))

        if subjects:
            for r in store.query(actor.tenant_id, base.with_(subjects=subjects)):
                add_row(r, "exact").exact = True
        if query_text.startswith("mem_"):
            for r in store.query(actor.tenant_id, base.with_(ids=[query_text])):
                add_row(r, "exact").exact = True

        q_vec: list[float] | None = None
        if has_query:
            for h in store.search_text(actor.tenant_id, base, query_tokens, SEARCH_LIMIT):
                want(h.memory_id, "bm25")
            vecs = d.embedder.embed([query_text])
            if vecs and any(x != 0 for x in vecs[0]):
                q_vec = vecs[0]
                for h in store.search_vector(actor.tenant_id, base, q_vec, SEARCH_LIMIT):
                    want(h.memory_id, "vector", h.score)
            # procedural strategy: guarantee candidates for form quotas
            for form in quota_forms:
                ff = base.with_(forms=[form])
                label = "procedural" if form == MemoryForm.PROCEDURAL else "bm25"
                for h in store.search_text(actor.tenant_id, ff, query_tokens, SEARCH_LIMIT):
                    want(h.memory_id, label)
                if q_vec is not None:
                    vlabel = "procedural" if form == MemoryForm.PROCEDURAL else "vector"
                    for h in store.search_vector(actor.tenant_id, ff, q_vec, SEARCH_LIMIT):
                        want(h.memory_id, vlabel, h.score)
        elif not has_exact_intent:
            # listing: no query → most recent per slot domain / quota form (relevance neutral)
            for slot in profile.domains:
                for r in store.query(actor.tenant_id, base.with_(domains=[slot.domain], limit=slot.k * 4)):
                    add_row(r, "listing")
            for quota in profile.form_quotas:
                if quota.form == MemoryForm.WORKING:
                    continue
                label = "procedural" if quota.form == MemoryForm.PROCEDURAL else "listing"
                for r in store.query(actor.tenant_id, base.with_(forms=[quota.form], limit=quota.k * 4)):
                    add_row(r, label)
        if pending:
            for r in store.query(actor.tenant_id, base.with_(ids=list(pending))):
                for s, sc in pending.get(r.memory_id, []):
                    e = add_row(r, s)
                    if s == "vector" or (s == "procedural" and sc is not None):
                        e.vector_score = max(e.vector_score if e.vector_score is not None else -1.0, sc or 0.0)

        # graph: KG neighbours of components/subjects + memory_links of the best lexical hits
        seeds = list(dict.fromkeys([*(q.components or []), *(q.subjects or [])]))
        if d.graph is not None and seeds:
            nb = d.graph.neighbors(tenant_id=actor.tenant_id, project_id=actor.project_id, seeds=seeds, depth=2)
            by_subject: dict[str, float] = {}
            for nbr in nb:
                by_subject[nbr.subject] = min(by_subject.get(nbr.subject, float("inf")), nbr.distance)
            for s in seeds:
                by_subject[s] = 0
            if by_subject:
                for r in store.query(actor.tenant_id, base.with_(subjects=list(by_subject))):
                    e = add_row(r, "graph")
                    e.graph_score = max(e.graph_score or 0.0, 0.8 * pow(0.7, by_subject.get(r.subject, 2)))
        link_seeds = [e for e in pool.values() if e.exact or "bm25" in e.strategies][:5]
        linked: dict[str, float] = {}
        for e in link_seeds:
            for link in store.list_links(actor.tenant_id, e.row.memory_id):
                if link.relation.value in ("contradicts", "supersedes"):
                    continue
                other = link.to_id if link.from_id == e.row.memory_id else link.from_id
                existing = pool.get(other)
                if existing is not None:
                    existing.strategies.add("graph")
                    existing.graph_score = max(existing.graph_score or 0.0, 0.5)
                else:
                    linked[other] = 0.5
        if linked:
            for r in store.query(actor.tenant_id, base.with_(ids=list(linked))):
                e = add_row(r, "graph")
                e.graph_score = max(e.graph_score or 0.0, linked.get(r.memory_id, 0.0))

        # ------------------------------------------------------------ hard access filter (defence in depth)
        stats = RetrievalStats(candidates=len(pool), memory_budget=memory_budget)
        clearance = d.role_clearance.get(actor.role, Classification.INTERNAL)
        t_asof = ms(as_of)
        for mid in list(pool):
            r = pool[mid].row
            if r.tenant_id != actor.tenant_id or (r.project_id is not None and r.project_id != actor.project_id):
                stats.isolation_violations += 1
                del pool[mid]
                continue
            denied = (
                bool(r.forgotten_at) or r.form == MemoryForm.WORKING or r.injection_mode.value == "off"
                or ms(r.valid_from) > t_asof or (r.valid_until is not None and not t_asof < ms(r.valid_until))
                or r.lifecycle_status not in statuses
                or (not temporal and r.lifecycle_status == LifecycleStatus.SUPERSEDED)
                or CLASSIFICATION_RANK[r.classification] > CLASSIFICATION_RANK[clearance]
                or (r.classification == Classification.RESTRICTED and not q.zdr)
                or (bool(r.access_roles) and actor.role not in r.access_roles)
                or (r.scope == MemoryScope.AGENT and r.provenance.created_by != actor.principal
                    and actor.role not in r.access_roles)
                or not (r.domain in slot_domains or r.form in quota_forms) or r.form not in forms
            )
            if denied:
                del pool[mid]
        stats.eligible = len(pool)

        # ------------------------------------------------------------ scoring
        entries = list(pool.values())
        if q_vec is not None:
            missing = [e for e in entries if e.vector_score is None]
            if missing:
                vecs2 = d.embedder.embed([row_index_text(e.row) for e in missing])
                for e, v in zip(missing, vecs2, strict=False):
                    e.vector_score = cosine(q_vec, v)
        bm = Bm25Index()
        doc_tokens: dict[str, set[str]] = {}
        for e in entries:
            toks = tokenize(row_index_text(e.row))
            bm.add(e.row.memory_id, toks)
            doc_tokens[e.row.memory_id] = set(toks)

        def score(e: _Entry) -> None:
            r = e.row
            if has_query or has_exact_intent:
                cov = term_coverage(query_tokens, doc_tokens.get(r.memory_id, set())) if has_query else 0.0
                s = bm.score(r.memory_id, query_tokens)[0] if has_query else 0.0
                lexical = 0.7 * cov + 0.3 * (s / (s + 2))
                rel = max(1.0 if e.exact else 0.0, e.graph_score or 0.0,
                          0.55 * lexical + 0.45 * max(0.0, e.vector_score or 0.0))
            else:
                rel = max(0.5, e.graph_score) if e.graph_score is not None else 0.5
            a = authority_score(r.trust_level, r.lifecycle_status)
            e.components = ScoreComponents(
                relevance=rel, temporal=temporal_score(r.valid_from, as_of, r.form), authority=a,
                applicability=applicability_score(r.project_id, actor.project_id, components_of(r), q.components),
                evidence=evidence_score(r.support_count, a))
            e.score = combine(weights, e.components)

        for e in entries:
            score(e)
        ranked = sorted((e for e in entries
                         if not (has_query or has_exact_intent)
                         or (e.components is not None and e.components.relevance >= profile.relevance_floor)),
                        key=_sort_key)

        # ------------------------------------------------------------ authoritative source: never override newer source
        stale: list[StaleItem] = []
        if d.verifier is not None and d.verify_on_retrieve and not temporal:
            keep: list[_Entry] = []
            for e in ranked:
                src = e.row.authoritative_source
                if src is not None and e.score >= profile.abstain_below_score:
                    chk = d.verifier.check(tenant_id=actor.tenant_id, memory=actions.to_unit(e.row))
                    if chk.verdict == "inconsistent":
                        detail = chk.detail or f"inconsistent with {src.kind}:{src.ref}"
                        actions.invalidate_stale(actor, e.row, detail, chk.evidence_id)
                        stale.append(StaleItem(memory_id=e.row.memory_id, reason=detail))
                        stats.stale_excluded += 1
                        continue
                keep.append(e)
            ranked = keep

        # ------------------------------------------------------------ dedupe identical facts, detect conflicts
        by_subj: dict[str, list[_Entry]] = {}
        deduped: list[_Entry] = []
        seen: set[str] = set()
        for e in ranked:
            key = f"{normalize_subject(e.row.subject)}|{e.row.content_hash}"
            if key in seen:
                continue  # same subject & same content → duplicate, keep best
            seen.add(key)
            deduped.append(e)
            if e.row.form == MemoryForm.SEMANTIC:
                by_subj.setdefault(normalize_subject(e.row.subject), []).append(e)
        conflicts: list[Conflict] = []
        excluded: set[str] = set()
        replaced: dict[str, _Entry] = {}
        for subject, group in by_subj.items():
            if len({g.row.content_hash for g in group}) < 2:
                continue
            stats.conflicts += 1
            mem_ids = [g.row.memory_id for g in group]
            question = f"Conflicting memories for '{group[0].row.subject}': which value matches the source of truth?"
            if d.verifier is None or temporal:
                excluded.update(mem_ids)
                conflicts.append(Conflict(subject=subject, memory_ids=mem_ids, resolution="unverified",
                                          unknown=UnknownItem(question=question, severity="low")))
                continue
            res = d.verifier.resolve(tenant_id=actor.tenant_id, project_id=actor.project_id,
                                     subject=group[0].row.subject, candidates=[actions.to_unit(g.row) for g in group])
            if res.verdict == "match" and res.memory_id in mem_ids:
                winner = next(g for g in group if g.row.memory_id == res.memory_id)
                losers = [g for g in group if g.row.memory_id != res.memory_id]
                new_row = actions.resolve_winner(actor, winner.row, [x.row for x in losers], res.evidence_id)
                excluded.update(x.row.memory_id for x in losers)
                updated = _Entry(row=new_row, strategies=set(winner.strategies), exact=winner.exact,
                                 vector_score=winner.vector_score, graph_score=winner.graph_score)
                score(updated)
                replaced[winner.row.memory_id] = updated
                stats.conflicts_resolved += 1
                any_superseded = any(x.row.lifecycle_status in INJECTABLE_STATUSES
                                     and ms(x.row.valid_from) <= ms(new_row.valid_from) for x in losers)
                conflicts.append(Conflict(subject=subject, memory_ids=mem_ids,
                                          resolution="superseded" if any_superseded else "loser_rejected",
                                          winner_id=res.memory_id))
            elif res.verdict == "none":
                actions.mark_contradicted(actor, [g.row for g in group], group[0].row.subject)
                excluded.update(mem_ids)
                stats.conflicts_contradicted += 1
                conflicts.append(Conflict(subject=subject, memory_ids=mem_ids, resolution="contradicted",
                                          unknown=UnknownItem(question=question, severity="medium")))
            else:
                excluded.update(mem_ids)
                conflicts.append(Conflict(subject=subject, memory_ids=mem_ids, resolution="unverified",
                                          unknown=UnknownItem(question=question, severity="low")))
        final_ranked = sorted((replaced.get(e.row.memory_id, e) for e in deduped if e.row.memory_id not in excluded),
                              key=_sort_key)

        # ------------------------------------------------------------ abstention + per-domain k
        passing = [e for e in final_ranked if e.score >= profile.abstain_below_score]
        selected: list[_Entry] = []
        used: set[str] = set()
        for slot in profile.domains:
            n = 0
            for e in passing:
                if n >= slot.k:
                    break
                if e.row.domain != slot.domain or e.row.memory_id in used:
                    continue
                selected.append(e)
                used.add(e.row.memory_id)
                n += 1
        for quota in profile.form_quotas:
            n = 0
            for e in passing:
                if n >= quota.k:
                    break
                if e.row.form != quota.form or e.row.memory_id in used:
                    continue
                selected.append(e)
                used.add(e.row.memory_id)
                n += 1
        selected.sort(key=_sort_key)

        # ------------------------------------------------------------ mode, envelope, token budget
        items: list[RetrievedMemory] = []
        shadow: list[RetrievedMemory] = []
        inj_tokens = shadow_tokens = 0
        for e in selected[: profile.max_items * 2]:
            r = e.row
            inject_ok = (not q.shadow_only and r.injection_mode.value == "inject"
                         and (r.lifecycle_status in inject_statuses_for(r.domain)
                              or (temporal and r.lifecycle_status == LifecycleStatus.SUPERSEDED)))
            mode: RetrievalMode = "inject" if inject_ok else "shadow"
            if mode == "inject" and len(items) >= profile.max_items:
                continue
            if mode == "shadow" and len(shadow) >= profile.max_items:
                continue
            instruction_like = "instruction_like" in r.flags or bool(detect_instruction_like(r.text))
            untrusted = r.trust_level == Trust.UNTRUSTED or instruction_like
            envelope = wrap_envelope(EnvelopeInput(
                memory_id=r.memory_id, version=r.version, domain=r.domain.value, form=r.form.value,
                trust_level=r.trust_level.value, lifecycle_status=r.lifecycle_status.value, valid_from=r.valid_from,
                text=r.text, untrusted=untrusted, instruction_like=instruction_like),
                envelope_nonce(retrieval_id, r.memory_id, d.envelope_secret))
            tokens = estimate_tokens(envelope)
            if mode == "inject":
                if inj_tokens + tokens > memory_budget:
                    continue
                inj_tokens += tokens
            else:
                if shadow_tokens + tokens > memory_budget:
                    continue
                shadow_tokens += tokens
            assert e.components is not None
            c = e.components
            item = RetrievedMemory(
                memory_id=r.memory_id, version=r.version, form=r.form, domain=r.domain, subject=r.subject,
                kind=r.kind, text=r.text, content=r.content, trust_level=r.trust_level,
                lifecycle_status=r.lifecycle_status, score=_r4(e.score),
                components=ScoreComponents(relevance=_r4(c.relevance), temporal=_r4(c.temporal),
                                           authority=_r4(c.authority), applicability=_r4(c.applicability),
                                           evidence=_r4(c.evidence)),
                strategies=sorted(e.strategies), rank=0, tokens=tokens, mode=mode, envelope=envelope,
                untrusted=untrusted, instruction_like=instruction_like, valid_from=r.valid_from,
                valid_until=r.valid_until, authoritative_source=r.authoritative_source, provenance=r.provenance)
            (items if mode == "inject" else shadow).append(item)
        for i, it in enumerate(items):
            it.rank = i + 1
            it.evidence_ids = [ev.evidence_id for ev in store.list_evidence(actor.tenant_id, it.memory_id)
                               if not ev.withdrawn_at]
        for i, it in enumerate(shadow):
            it.rank = i + 1
        abstained = not passing or (not items and not shadow)
        injected_domains = {i.domain for i in items}
        missing_required = [s.domain for s in profile.domains if s.required and s.domain not in injected_domains]
        stats.returned = len(items)
        stats.shadow_returned = len(shadow)
        stats.tokens = inj_tokens
        stats.abstained = abstained

        # ------------------------------------------------------------ usage log (shadow/inject) + audit
        usage = [UsageRecord(tenant_id=actor.tenant_id, retrieval_id=retrieval_id, memory_id=it.memory_id,
                             memory_version=it.version, mode=it.mode, rank=it.rank, score=it.score, tokens=it.tokens)
                 for it in [*items, *shadow]]
        record = RetrievalRecord(
            retrieval_id=retrieval_id, tenant_id=actor.tenant_id, project_id=actor.project_id,
            task_id=q.task_contract_ref, agent_run_id=actor.agent_run_id, principal=actor.principal,
            role=actor.role.value, profile_id=profile.profile_id,
            query_hash=hash_object(f"{query_text}|{','.join(subjects)}|{','.join(q.components or [])}"),
            mode="shadow" if q.shadow_only else "inject", abstained=abstained,
            conflicts=[cf.model_dump(mode="json", exclude_none=True) for cf in conflicts], stats=stats, created_at=now)
        ops: list[StoreOp] = [RecordRetrieval(record=record, usage=usage)]
        if items:
            ops.append(Touch(memory_ids=[i.memory_id for i in items], at=now))
        restricted = [it.memory_id for it in [*items, *shadow]
                      if (pe := pool.get(it.memory_id)) is not None and pe.row.classification == Classification.RESTRICTED]
        if restricted:
            ops.append(actions.audit_op(actor, "read.restricted", restricted, "retrieve", {"retrieval_id": retrieval_id}))
        store.apply(actor.tenant_id, ops)
        return RetrieveResult(retrieval_id=retrieval_id, profile_id=profile.profile_id, items=items, shadow=shadow,
                              conflicts=conflicts, abstained=abstained, stale=stale, missing_required=missing_required,
                              memory_budget=memory_budget, tokens_used=inj_tokens)


__all__ = [
    "CLASSIFICATION_RANK",
    "DEFAULT_ROLE_CLEARANCE",
    "EngineActions",
    "RequirementProfile",
    "RetrievalDeps",
    "RetrievalEngine",
    "components_of",
]
