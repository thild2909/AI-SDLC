"""MemoryManager — S8 Memory API (docs/07 §10): write · retrieve · get · update · supersede · transition · link ·
consolidate · forget · feedback · explain, plus evidence management, revalidation hook and maintenance sweep.

Tenant isolation (store per tenant + RLS), RBAC per role/domain, provenance, audit, idempotency, optimistic
concurrency (expected_version). Agents never reach the database directly: Agent → Harness → Memory API.
"""
from __future__ import annotations

import logging
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any

from msn_ai.core.vocabulary import AgentRole, Trust

from .embedding import Embedder, HashingEmbedder
from .errors import MemoryError
from .governance.admission import (
    DEFAULT_ADMISSION_POLICY,
    DEFAULT_ROLE_WRITE_DOMAINS,
    AdmissionPolicy,
    admit_content,
    assert_evidence,
    assert_single_tenant_run,
    instruction_flags,
    is_agent_actor,
    is_human_principal,
    is_system_principal,
    resolve_trust,
)
from .governance.scanners import DEFAULT_SCANNER, Scanner
from .ids import (
    Clock,
    IdGenerator,
    SystemClock,
    UlidIds,
    add_days,
    canonical_json,
    hash_object,
    ms,
    norm_iso,
    to_iso,
)
from .lifecycle import (
    ACTIVE_STATUSES,
    DEFAULT_RETENTION,
    INJECTABLE_STATUSES,
    RetentionPolicy,
    assert_transition,
    can_transition,
    retention_for,
    retirement_status,
)
from .ports import (
    AuthoritativeSourceVerifier,
    CacheInvalidator,
    GraphProvider,
    MemoryEvent,
    MemoryEventSink,
    MemoryEventType,
    RunTenancyResolver,
)
from .profiles import DEFAULT_REGISTRY, ProfileRegistry, RequirementProfile
from .retrieval import CLASSIFICATION_RANK, DEFAULT_ROLE_CLEARANCE, RetrievalDeps, RetrievalEngine
from .store.memory_store import index_text
from .store.types import (
    AddEvidence,
    AddLink,
    Audit,
    AuditEntry,
    ChangeInfo,
    EvidenceRow,
    HardDelete,
    InsertVersion,
    LinkRow,
    MemoryRow,
    MemoryStore,
    ProfileRecord,
    ProjectExact,
    ProjectVisible,
    SetFeedback,
    SetOutcome,
    StoreOp,
    UnitFilter,
    WithdrawEvidence,
)
from .types import (
    Classification,
    ConsolidationMode,
    ConsolidationReport,
    EvidenceRefInput,
    EvidenceView,
    FeedbackSignal,
    ForgetReason,
    ForgetResult,
    InjectionMode,
    LifecycleStatus,
    MemoryActor,
    MemoryDomain,
    MemoryForm,
    MemoryRelation,
    MemoryScope,
    MemorySelector,
    MemoryUnit,
    Provenance,
    ProvenanceTrail,
    RetrieveQuery,
    RetrieveResult,
    SelectExpired,
    SelectIds,
    SelectProject,
    SelectSubject,
    SelectTask,
    SelectTenant,
    SourceRef,
    TaskOutcome,
    TrailEvidence,
    TrailHistory,
    TrailLink,
    TrailUsage,
    WriteInput,
)

log = logging.getLogger(__name__)

#: Evidence source kinds considered independent of untrusted content (Authority vocabulary, docs/03 §9).
INDEPENDENT_EVIDENCE_KINDS = frozenset({"repo", "ci", "our_run", "telemetry", "human_review"})
SYSTEM_PRINCIPAL = "system:memory"
UPDATABLE_ALWAYS = frozenset({"confidence", "injection_mode", "access_roles", "classification", "valid_from",
                              "valid_until", "authoritative_source", "retention_policy", "trust_level"})
UPDATABLE_CONTENT = frozenset({"content", "text", "cue", "action", "kind", "subject"})


@dataclass
class RevalidationReport:
    checked: int = 0
    consistent: list[str] = field(default_factory=list)
    invalidated: list[str] = field(default_factory=list)
    unavailable: list[str] = field(default_factory=list)


@dataclass
class SweepReport:
    expired: list[str] = field(default_factory=list)
    revalidation: RevalidationReport = field(default_factory=RevalidationReport)
    decayed: list[str] = field(default_factory=list)
    archived: list[str] = field(default_factory=list)
    rejected_stale: list[str] = field(default_factory=list)


@dataclass
class WithdrawResult:
    affected: list[str]
    retired: list[str]


def render_text(content: Any, cue: str | None = None, action: str | None = None) -> str:
    """Searchable text when the writer did not supply one."""
    body = content if isinstance(content, str) else canonical_json(content)
    return "\n".join(x for x in (f"When: {cue}" if cue else "", f"Do: {action}" if action else "", body) if x)


#: Flag of learning memories proposed by the LLM lesson proposer (msn_ai.learning.proposer): created as shadow
#: candidates and promotable to validated/approved only by a human principal.
LLM_PROPOSED_FLAG = "llm_proposed"


def check_learning_content(domain: MemoryDomain, content: Any) -> bool:
    """Learning content carrying `learning_kind` must be a valid LearningRecord (msn_ai.learning.record).
    Returns True when the content is marked `llm_proposed`."""
    if domain != MemoryDomain.LEARNING or not isinstance(content, dict) or "learning_kind" not in content:
        return False
    from pydantic import ValidationError

    from msn_ai.learning.record import validate_learning_content

    try:
        rec = validate_learning_content(content)
    except ValidationError as e:
        detail = "; ".join(f"{'.'.join(map(str, x['loc'])) or 'content'}: {x['msg']}" for x in e.errors()[:5])
        raise MemoryError("INVALID_INPUT", f"Invalid learning record: {detail}") from None
    return rec.llm_proposed


def normalize_evidence(refs: Sequence[str | EvidenceRefInput]) -> list[EvidenceRefInput]:
    out: dict[str, EvidenceRefInput] = {}
    for r in refs:
        e = EvidenceRefInput(evidence_id=r) if isinstance(r, str) else r
        if not e.evidence_id.strip():
            raise MemoryError("INVALID_INPUT", "evidence_id must be non-empty")
        out.setdefault(e.evidence_id, e)
    return list(out.values())


class MemoryManager:
    def __init__(
        self, store: MemoryStore, *, profiles: ProfileRegistry | None = None, embedder: Embedder | None = None,
        clock: Clock | None = None, ids: IdGenerator | None = None, verifier: AuthoritativeSourceVerifier | None = None,
        graph: GraphProvider | None = None, events: MemoryEventSink | None = None,
        invalidators: Sequence[CacheInvalidator] = (), admission: AdmissionPolicy = DEFAULT_ADMISSION_POLICY,
        retention: RetentionPolicy = DEFAULT_RETENTION, run_tenancy: RunTenancyResolver | None = None,
        rule_extractors: Sequence[str] = (), role_write_domains: dict[AgentRole, Sequence[MemoryDomain]] | None = None,
        role_clearance: dict[AgentRole, Classification] | None = None, verify_on_retrieve: bool = True,
        wrong_feedback_threshold: int = 2, envelope_secret: str = "", scanner: Scanner = DEFAULT_SCANNER,
        consolidation: Any = None,
        profile_overlay: Callable[[str, str], RequirementProfile | None] | None = None,
    ) -> None:
        from .consolidation import ConsolidationEngine, ConsolidationOptions

        self.store = store
        self.profiles = profiles or DEFAULT_REGISTRY
        #: (tenant, profile name) → the Loop C-ADOPTED RequirementProfile of that name (learning.adopted), or None
        self.profile_overlay = profile_overlay
        self.embedder: Embedder = embedder or HashingEmbedder(256)
        self.clock: Clock = clock or SystemClock()
        self.ids: IdGenerator = ids or UlidIds()
        self.verifier = verifier
        self.events = events
        self.invalidators: list[CacheInvalidator] = list(invalidators)
        self.admission = admission
        self.retention = retention
        self.run_tenancy = run_tenancy
        self.rule_extractors = frozenset(rule_extractors)
        self.role_write_domains = dict(role_write_domains or {})
        self.role_clearance = {**DEFAULT_ROLE_CLEARANCE, **(role_clearance or {})}
        self.wrong_threshold = wrong_feedback_threshold
        self.scanner = scanner
        self.engine = RetrievalEngine(RetrievalDeps(
            store=store, profiles=self.profiles, embedder=self.embedder, clock=self.clock, ids=self.ids, actions=self,
            verifier=verifier, graph=graph, verify_on_retrieve=verify_on_retrieve, role_clearance=self.role_clearance,
            envelope_secret=envelope_secret, profile_overlay=profile_overlay))
        opts = consolidation if isinstance(consolidation, ConsolidationOptions) else ConsolidationOptions()
        self.consolidator = ConsolidationEngine(self, opts)

    def register_cache_invalidator(self, inv: CacheInvalidator) -> None:
        if inv not in self.invalidators:
            self.invalidators.append(inv)

    # ================================================================== write
    def write(self, i: WriteInput) -> MemoryUnit:
        actor = i.actor
        if not i.idempotency_key.strip():
            raise MemoryError("INVALID_INPUT", "idempotency_key is required")
        if not i.subject.strip():
            raise MemoryError("INVALID_INPUT", "subject is required")
        now = self.now()
        valid_from = norm_iso(i.valid_from) if i.valid_from else now
        valid_until_in = norm_iso(i.valid_until) if i.valid_until else None
        if valid_until_in and not ms(valid_until_in) > ms(valid_from):
            raise MemoryError("INVALID_INPUT", "valid_until must be after valid_from")
        if i.confidence is not None and not 0 <= i.confidence <= 1:
            raise MemoryError("INVALID_INPUT", "confidence must be within [0,1]")

        # tenancy: a run touching >1 tenant never creates memory
        run_tenants = i.run_tenants
        if not run_tenants and actor.agent_run_id and self.run_tenancy is not None:
            run_tenants = self.run_tenancy.tenants_touched(actor.agent_run_id)
        assert_single_tenant_run(actor, run_tenants)

        project_id = self._project_for(actor, i.scope)
        evidence = normalize_evidence(i.evidence_refs)
        request_hash = hash_object({
            "form": i.form.value, "domain": i.domain.value, "scope": i.scope.value, "subject": i.subject,
            "content": i.content, "text": i.text, "cue": i.cue, "action": i.action,
            "kind": i.kind.value if i.kind else None, "evidence": sorted(e.evidence_id for e in evidence),
            "source": i.authoritative_source.model_dump() if i.authoritative_source else None,
            "validFrom": i.valid_from, "validUntil": i.valid_until, "projectId": project_id,
        })

        existing = self.store.find_by_idempotency_key(actor.tenant_id, i.idempotency_key)
        if existing is not None:
            if existing.request_hash and existing.request_hash != request_hash:
                raise MemoryError("IDEMPOTENCY_MISMATCH",
                                  f"Idempotency key '{i.idempotency_key}' was already used with a different payload")
            return self.view(existing)

        # RBAC: role → writable domains (working memory is a per-task scratchpad, exempt)
        if i.form != MemoryForm.WORKING and is_agent_actor(actor):
            allowed = (self.role_write_domains.get(actor.role) or self.profiles.writable_domains(actor.role)
                       or DEFAULT_ROLE_WRITE_DOMAINS.get(actor.role, ()))
            if i.domain not in allowed:
                raise MemoryError("DOMAIN_NOT_WRITABLE",
                                  f"Role '{actor.role.value}' may not write '{i.domain.value}' memory")
        assert_evidence(i.form, i.domain, len(evidence), self.admission)
        llm_proposed = check_learning_content(i.domain, i.content)

        classification =(i.sensitivity.classification if i.sensitivity and i.sensitivity.classification
                          else Classification.INTERNAL)
        raw_text = i.text if i.text is not None else render_text(i.content, i.cue, i.action)
        admitted = admit_content(raw_text, i.content, classification,
                                 [c.value for c in i.sensitivity.categories] if i.sensitivity else None,
                                 policy=self.admission, scanner=self.scanner)
        instr = instruction_flags(admitted.text, admitted.content)
        rule_extracted = i.extractor is not None and i.extractor in self.rule_extractors
        if i.extractor is not None and not rule_extracted:
            raise MemoryError("FORBIDDEN", f"Unknown rule extractor '{i.extractor}'")
        trust = resolve_trust(actor, i.source_trust, rule_extracted, bool(instr))
        flags = [*admitted.flags, *(["instruction_like", *(f"instruction:{x}" for x in instr)] if instr else [])]
        if llm_proposed:  # LLM lesson proposals: shadow candidate, at most internal trust, never rule-extracted
            if rule_extracted:
                raise MemoryError("FORBIDDEN", "LLM-proposed learning cannot be written as a rule extraction")
            flags.append(LLM_PROPOSED_FLAG)
            trust = Trust.UNTRUSTED if trust == Trust.UNTRUSTED else Trust.INTERNAL
        content_hash = hash_object({"content": admitted.content, "cue": i.cue, "action": i.action,
                                    "kind": i.kind.value if i.kind else None})

        # value filter: novelty — identical active fact on the same subject → reuse it and add the new evidence
        if i.form != MemoryForm.WORKING:
            dupes = self.store.query(actor.tenant_id, UnitFilter(
                subjects=[i.subject], domains=[i.domain], forms=[i.form], statuses=list(ACTIVE_STATUSES),
                project=ProjectExact(project_id) if project_id else ProjectVisible(None)))
            dupe = next((x for x in dupes if x.content_hash == content_hash), None)
            if dupe is not None:
                ev_rows = self._evidence_rows(actor, dupe.memory_id, evidence, now)
                self.store.apply(actor.tenant_id, [
                    *([AddEvidence(rows=ev_rows)] if ev_rows else []),
                    self.audit_op(actor, "write.deduplicated", [dupe.memory_id], "identical active memory exists",
                                  {"idempotency_key": i.idempotency_key}),
                ])
                return self.view(self._must_current(actor.tenant_id, dupe.memory_id))

        rule, retention_name = retention_for(i.form, i.domain, self.retention)
        valid_until = valid_until_in or (add_days(valid_from, rule.ttl_days) if rule.ttl_days is not None else None)
        memory_id = self.ids.next("mem")
        method = (f"rule:{i.extractor}" if rule_extracted else "agent" if is_agent_actor(actor)
                  else "system" if is_system_principal(actor) else "human")
        row = MemoryRow(
            memory_id=memory_id, version=1, tenant_id=actor.tenant_id, project_id=project_id, scope=i.scope,
            form=i.form, domain=i.domain, subject=i.subject.strip(), cue=i.cue or None, action=i.action or None,
            kind=i.kind, content=admitted.content, text=admitted.text, authoritative_source=i.authoritative_source,
            provenance=Provenance(created_by=actor.principal, agent_run_id=actor.agent_run_id, task_id=i.task_id,
                                  method=method),
            trust_level=trust, confidence=i.confidence,
            lifecycle_status=LifecycleStatus.OBSERVED if rule_extracted else LifecycleStatus.CANDIDATE,
            injection_mode=InjectionMode.SHADOW if llm_proposed else i.injection_mode or InjectionMode.SHADOW,
            classification=classification,
            access_roles=list(i.access_roles or []), valid_from=valid_from, valid_until=valid_until,
            retention_policy=retention_name, created_at=now, updated_at=now, support_count=len(evidence),
            sensitivity=admitted.sensitivity, flags=flags, content_hash=content_hash,
            idempotency_key=i.idempotency_key, request_hash=request_hash, indexed=True,
            embedding=self._embed_row(i.subject, admitted.text, i.cue, i.action),
            revalidate_at=add_days(now, rule.revalidate_days)
            if rule.revalidate_days is not None and i.authoritative_source else None,
            change=ChangeInfo(by=actor.principal, reason="write", kind="write"),
        )
        self.store.apply(actor.tenant_id, [
            InsertVersion(row=row, expected_prev_version=None),
            *([AddEvidence(rows=self._evidence_rows(actor, memory_id, evidence, now))] if evidence else []),
            self.audit_op(actor, "write", [memory_id], "write", {
                "form": i.form.value, "domain": i.domain.value, "status": row.lifecycle_status.value,
                "findings": [f"{c}:{t}@{p}" for c, t, p in admitted.findings], "flags": flags}),
        ])
        self._emit("memory.candidate_created", actor.tenant_id, memory_id, now,
                   {"status": row.lifecycle_status.value, "domain": i.domain.value, "form": i.form.value})
        return self.view(self._must_current(actor.tenant_id, memory_id))

    # ================================================================== retrieve
    def retrieve(self, q: RetrieveQuery) -> RetrieveResult:
        return self.engine.retrieve(q)

    # ================================================================== get / history
    def get(self, actor: MemoryActor, memory_id: str, version: int | None = None) -> MemoryUnit:
        cur = self.must_get(actor, memory_id)
        row = cur
        if version is not None and version != cur.version:
            v = self.store.get_version(actor.tenant_id, memory_id, version)
            if v is None:
                raise MemoryError("NOT_FOUND", f"Memory {memory_id} has no version {version}")
            row = v
        if row.classification == Classification.RESTRICTED:
            self.store.apply(actor.tenant_id, [self.audit_op(actor, "read.restricted", [memory_id], "get")])
        return self.view(row)

    def history(self, actor: MemoryActor, memory_id: str) -> list[MemoryUnit]:
        self.must_get(actor, memory_id)
        return [self.view(r) for r in self.store.list_versions(actor.tenant_id, memory_id)]

    # ================================================================== update
    def update(self, actor: MemoryActor, memory_id: str, expected_version: int, patch: dict[str, Any],
               reason: str) -> MemoryUnit:
        cur = self.must_get(actor, memory_id)
        if cur.version != expected_version:
            raise MemoryError("VERSION_CONFLICT",
                              f"Memory {memory_id} is at version {cur.version}, expected {expected_version}")
        keys = [k for k, v in patch.items() if v is not None]
        for k in keys:
            if k in UPDATABLE_CONTENT:
                if cur.lifecycle_status not in (LifecycleStatus.CANDIDATE, LifecycleStatus.OBSERVED):
                    raise MemoryError("IMMUTABLE_FIELD", f"'{k}' of a {cur.lifecycle_status.value} memory cannot "
                                                         "change; write a new memory and supersede")
            elif k not in UPDATABLE_ALWAYS:
                raise MemoryError("IMMUTABLE_FIELD",
                                  f"Field '{k}' cannot be updated (use transition/supersede/add_evidence)")
        p = {k: patch[k] for k in keys}
        if "trust_level" in p and Trust(p["trust_level"]) != cur.trust_level and Trust(p["trust_level"]) != Trust.UNTRUSTED:
            raise MemoryError("FORBIDDEN", "trust_level can only be lowered to untrusted via update")
        nxt: dict[str, Any] = dict(p)
        if "authoritative_source" in nxt and isinstance(nxt["authoritative_source"], dict):
            nxt["authoritative_source"] = SourceRef.model_validate(nxt["authoritative_source"])
        for tk in ("valid_from", "valid_until"):
            if tk in nxt:
                nxt[tk] = norm_iso(nxt[tk])
        content_changed = any(k in UPDATABLE_CONTENT for k in keys) or "classification" in p
        if content_changed:
            content = p.get("content", cur.content)
            if "content" in p:
                check_learning_content(cur.domain, content)
            cue = p.get("cue", cur.cue)
            action = p.get("action", cur.action)
            text = p.get("text") or (render_text(content, cue, action) if any(k in p for k in ("content", "cue", "action"))
                                     else cur.text)
            classification = Classification(p.get("classification", cur.classification))
            admitted = admit_content(text, content, classification, cur.sensitivity, policy=self.admission,
                                     scanner=self.scanner)
            instr = instruction_flags(admitted.text, admitted.content)
            nxt["text"] = admitted.text
            nxt["content"] = admitted.content
            nxt["sensitivity"] = admitted.sensitivity
            nxt["flags"] = [*admitted.flags, *(["instruction_like", *(f"instruction:{x}" for x in instr)]
                                               if instr else []),
                            *([LLM_PROPOSED_FLAG] if LLM_PROPOSED_FLAG in cur.flags else [])]
            if instr:
                nxt["trust_level"] = Trust.UNTRUSTED
            kind = p.get("kind", cur.kind)
            nxt["content_hash"] = hash_object({"content": admitted.content, "cue": cue, "action": action,
                                               "kind": str(kind) if kind else None})
            nxt["embedding"] = self._embed_row(p.get("subject", cur.subject), admitted.text, cue, action)
        if "injection_mode" in p:
            nxt["flags"] = list(dict.fromkeys([*(f for f in nxt.get("flags", cur.flags) if f != "decayed"),
                                               "injection_pinned"]))
        vf = nxt.get("valid_from", cur.valid_from)
        vu = nxt.get("valid_until", cur.valid_until)
        if vu and not ms(vu) > ms(vf):
            raise MemoryError("INVALID_INPUT", "valid_until must be after valid_from")
        row = self._commit(actor, cur, nxt, ChangeInfo(by=actor.principal, reason=reason, kind="update"),
                           [self.audit_op(actor, "update", [memory_id], reason, {"fields": keys})])
        self._emit("memory.updated", actor.tenant_id, memory_id, row.updated_at, {"fields": keys, "version": row.version})
        if content_changed:
            self._invalidate(actor.tenant_id, [memory_id], "update")
        return self.view(row)

    # ================================================================== evidence
    def add_evidence(self, actor: MemoryActor, memory_id: str, refs: Sequence[str | EvidenceRefInput]) -> MemoryUnit:
        cur = self.must_get(actor, memory_id)
        rows = self._evidence_rows(actor, memory_id, normalize_evidence(refs), self.now())
        self.store.apply(actor.tenant_id, [AddEvidence(rows=rows), self.audit_op(
            actor, "evidence.add", [memory_id], "add evidence", {"evidence": [r.evidence_id for r in rows]})])
        return self.view(self._must_current(actor.tenant_id, cur.memory_id))

    def withdraw_evidence(self, actor: MemoryActor, evidence_id: str, reason: str) -> WithdrawResult:
        """Withdraw an evidence row everywhere it supports memory (e.g. the test it relied on proved flaky).
        validated/approved memories whose support drops to 0 are retired automatically (docs/07 §6)."""
        now = self.now()
        affected = self.store.memories_by_evidence(actor.tenant_id, evidence_id)
        if not affected:
            return WithdrawResult(affected=[], retired=[])
        self.store.apply(actor.tenant_id, [
            WithdrawEvidence(evidence_id=evidence_id, at=now, reason=reason),
            self.audit_op(actor, "evidence.withdraw", affected, reason, {"evidence_id": evidence_id}),
        ])
        retired: list[str] = []
        for mid in affected:
            row = self.store.get_current(actor.tenant_id, mid)
            if row is None or row.support_count > 0 or row.lifecycle_status not in INJECTABLE_STATUSES:
                continue
            self._commit(actor, row, {"lifecycle_status": LifecycleStatus.RETIRED}, ChangeInfo(
                by=actor.principal, reason=f"support dropped to 0 (evidence {evidence_id} withdrawn: {reason})",
                kind="retire"), [self.audit_op(actor, "transition", [mid], "support=0 → retired",
                                               {"from": row.lifecycle_status.value, "to": "retired"})])
            self._emit("memory.transitioned", actor.tenant_id, mid, now,
                       {"from": row.lifecycle_status.value, "to": "retired", "reason": "support=0"})
            retired.append(mid)
        if retired:
            self._invalidate(actor.tenant_id, retired, "retired")
        return WithdrawResult(affected=affected, retired=retired)

    # ================================================================== transition
    def transition(self, actor: MemoryActor, memory_id: str, to: LifecycleStatus | str,
                   evidence_refs: Sequence[str | EvidenceRefInput] = (), reason: str = "") -> MemoryUnit:
        target = LifecycleStatus(to)
        cur = self.must_get(actor, memory_id)
        if cur.lifecycle_status == target:
            return self.view(cur)  # idempotent
        if target == LifecycleStatus.SUPERSEDED:
            raise MemoryError("ILLEGAL_TRANSITION", "Use supersede() to supersede a memory")
        assert_transition(cur.lifecycle_status, target)
        now = self.now()
        new_evidence = self._evidence_rows(actor, memory_id, normalize_evidence(evidence_refs), now)
        existing = self.store.list_evidence(actor.tenant_id, memory_id)
        known = {e.evidence_id for e in existing}
        active = [*(e for e in existing if not e.withdrawn_at), *(e for e in new_evidence if e.evidence_id not in known)]
        changes: dict[str, Any] = {"lifecycle_status": target}
        if target in (LifecycleStatus.VALIDATED, LifecycleStatus.APPROVED):
            if "instruction_like" in cur.flags:
                raise MemoryError("INSTRUCTION_LIKE_PROMOTION", f"Memory {memory_id} contains instruction-like text "
                                                                "and can never be promoted (poisoning defence)")
            if LLM_PROPOSED_FLAG in cur.flags and not is_human_principal(actor):
                raise MemoryError("APPROVAL_REQUIRES_HUMAN", f"Memory {memory_id} was proposed by an LLM; only a "
                                                             "human may validate or approve it")
            if not active:
                raise MemoryError("EVIDENCE_REQUIRED", f"Promotion to {target.value} requires at least one active "
                                                       "evidence row")
            if "injection_pinned" not in cur.flags and cur.injection_mode == InjectionMode.SHADOW:
                changes["injection_mode"] = InjectionMode.INJECT
        if target == LifecycleStatus.APPROVED:
            if is_agent_actor(actor):
                raise MemoryError("APPROVAL_REQUIRES_HUMAN", "Agents cannot approve memory; approval requires an "
                                                             "owner or policy principal")
            if cur.trust_level == Trust.UNTRUSTED:
                # evidence supplied together with the untrusted write is not independent of it
                write_ev = {e.evidence_id for e in existing
                            if e.added_at == cur.created_at and e.added_by == cur.provenance.created_by}
                independent = [e for e in active
                               if e.source_kind in INDEPENDENT_EVIDENCE_KINDS and e.evidence_id not in write_ev]
                if not independent:
                    raise MemoryError("UNTRUSTED_PROMOTION", f"Memory {memory_id} comes from an untrusted source; "
                                                             "approval requires independent evidence "
                                                             f"({'/'.join(sorted(INDEPENDENT_EVIDENCE_KINDS))})")
            changes["trust_level"] = Trust.SYSTEM if cur.trust_level == Trust.SYSTEM else Trust.APPROVED
        row = self._commit(actor, cur, changes, ChangeInfo(by=actor.principal, reason=reason, kind="transition"), [
            *([AddEvidence(rows=new_evidence)] if new_evidence else []),
            self.audit_op(actor, "transition", [memory_id], reason,
                          {"from": cur.lifecycle_status.value, "to": target.value}),
        ])
        self._emit("memory.transitioned", actor.tenant_id, memory_id, now,
                   {"from": cur.lifecycle_status.value, "to": target.value, "reason": reason})
        if target not in ACTIVE_STATUSES:
            self._invalidate(actor.tenant_id, [memory_id], f"transition:{target.value}")
        return self.view(row)

    # ================================================================== supersede
    def supersede(self, actor: MemoryActor, old_id: str, new_id: str, reason: str) -> None:
        if old_id == new_id:
            raise MemoryError("INVALID_INPUT", "A memory cannot supersede itself")
        old = self.must_get(actor, old_id)
        new = self.must_get(actor, new_id)
        if old.lifecycle_status == LifecycleStatus.SUPERSEDED and old.superseded_by == new_id:
            return  # idempotent
        assert_transition(old.lifecycle_status, LifecycleStatus.SUPERSEDED)
        if new.lifecycle_status not in INJECTABLE_STATUSES:
            raise MemoryError("INVALID_INPUT", f"Superseding memory must be validated or approved (is "
                                               f"{new.lifecycle_status.value})")
        now = self.now()
        cut = new.valid_from if ms(new.valid_from) > ms(old.valid_from) else now
        valid_until = old.valid_until if old.valid_until and ms(old.valid_until) < ms(cut) else cut
        old_next = self._next_row(old, {"lifecycle_status": LifecycleStatus.SUPERSEDED, "superseded_by": new_id,
                                        "valid_until": valid_until},
                                  ChangeInfo(by=actor.principal, reason=reason, kind="supersede"), now)
        new_next = self._next_row(new, {"supersedes": old_id},
                                  ChangeInfo(by=actor.principal, reason=f"supersedes {old_id}: {reason}",
                                             kind="supersede"), now)
        self.store.apply(actor.tenant_id, [
            InsertVersion(row=old_next, expected_prev_version=old.version),
            InsertVersion(row=new_next, expected_prev_version=new.version),
            AddLink(link=LinkRow(tenant_id=actor.tenant_id, from_id=new_id, to_id=old_id,
                                 relation=MemoryRelation.SUPERSEDES, created_at=now)),
            self.audit_op(actor, "supersede", [old_id, new_id], reason),
        ])
        self._emit("memory.transitioned", actor.tenant_id, old_id, now, {
            "from": old.lifecycle_status.value, "to": "superseded", "superseded_by": new_id,
            "domain": old.domain.value, "subject": old.subject})
        self._invalidate(actor.tenant_id, [old_id], "superseded")

    def supersede_chain(self, actor: MemoryActor, memory_id: str) -> list[str]:
        """Full supersede chain (oldest → newest) containing memory_id."""
        start = self.must_get(actor, memory_id)
        seen = {start.memory_id}
        back: list[str] = []
        cur: MemoryRow | None = start
        while cur is not None and cur.supersedes and cur.supersedes not in seen:
            seen.add(cur.supersedes)
            back.insert(0, cur.supersedes)
            cur = self.store.get_current(actor.tenant_id, cur.supersedes)
        fwd: list[str] = []
        cur = start
        while cur is not None and cur.superseded_by and cur.superseded_by not in seen:
            seen.add(cur.superseded_by)
            fwd.append(cur.superseded_by)
            cur = self.store.get_current(actor.tenant_id, cur.superseded_by)
        return [*back, start.memory_id, *fwd]

    # ================================================================== link
    def link(self, actor: MemoryActor, frm: str, to: str, relation: MemoryRelation | str) -> None:
        if frm == to:
            raise MemoryError("INVALID_INPUT", "Cannot link a memory to itself")
        self.must_get(actor, frm)
        self.must_get(actor, to)
        self.store.apply(actor.tenant_id, [AddLink(link=LinkRow(tenant_id=actor.tenant_id, from_id=frm, to_id=to,
                                                                relation=MemoryRelation(relation),
                                                                created_at=self.now()))])

    # ================================================================== consolidate
    def consolidate(self, actor: MemoryActor, scope: MemoryScope | str, mode: ConsolidationMode) -> ConsolidationReport:
        return self.consolidator.run(actor, MemoryScope(scope), mode)

    # ================================================================== forget
    def forget(self, actor: MemoryActor, selector: MemorySelector, reason: ForgetReason, hard: bool) -> ForgetResult:
        """Forget across ALL stores: structured rows, text + vector indexes, evidence, links, usage log and every
        registered cache (Redis, cached context packages). Erasure/offboarding are always physical (docs/07 §9)."""
        if is_agent_actor(actor) and not (isinstance(selector, SelectTask) and reason == "expiry"):
            raise MemoryError("FORBIDDEN", "Agents may only expire their own task working memory; other forgetting "
                                           "requires an owner/system principal")
        if isinstance(selector, SelectTenant) and reason != "offboarding":
            raise MemoryError("INVALID_INPUT", "Tenant-wide forget requires reason 'offboarding'")
        hard = hard or reason in ("erasure", "offboarding")
        now = self.now()
        visible = ProjectVisible(actor.project_id) if actor.project_id else None
        f: UnitFilter
        if isinstance(selector, SelectIds):
            f = UnitFilter(ids=list(selector.ids), project=visible)
        elif isinstance(selector, SelectSubject):
            f = UnitFilter(subjects=[selector.subject],
                           project=ProjectExact(selector.project_id) if selector.project_id else visible)
        elif isinstance(selector, SelectProject):
            if actor.project_id and actor.project_id != selector.project_id:
                raise MemoryError("FORBIDDEN", "Cannot forget another project")
            f = UnitFilter(project=ProjectExact(selector.project_id))
        elif isinstance(selector, SelectTenant):
            f = UnitFilter()
        elif isinstance(selector, SelectExpired):
            f = UnitFilter(expired_at=norm_iso(selector.as_of) if selector.as_of else now,
                           statuses=[*ACTIVE_STATUSES, LifecycleStatus.REJECTED, LifecycleStatus.RETIRED],
                           project=visible)
        else:
            f = UnitFilter(task_id=selector.task_id, forms=[MemoryForm.WORKING], project=visible)
        f.include_forgotten = hard
        rows = [r for r in self.store.query(actor.tenant_id, f)
                if not isinstance(selector, SelectTask) or not is_agent_actor(actor)
                or r.provenance.created_by == actor.principal or actor.role in r.access_roles]
        ids = [r.memory_id for r in rows]
        audit_id = self.ids.next("aud")
        audit = Audit(entry=AuditEntry(
            tenant_id=actor.tenant_id, audit_id=audit_id, action="forget.hard" if hard else "forget.soft",
            principal=actor.principal, role=actor.role.value, memory_ids=ids, reason=reason,
            detail={"selector": type(selector).__name__, "count": len(ids)}, at=now))
        if hard:
            self.store.apply(actor.tenant_id, [HardDelete(memory_ids=ids), audit] if ids else [audit])
        else:
            ops: list[StoreOp] = [InsertVersion(row=self._next_row(r, {
                "lifecycle_status": retirement_status(r.lifecycle_status) or r.lifecycle_status, "forgotten_at": now,
                "indexed": False, "embedding": None}, ChangeInfo(by=actor.principal, reason=f"forget:{reason}",
                                                                   kind="forget"), now),
                expected_prev_version=r.version) for r in rows]
            self.store.apply(actor.tenant_id, [*ops, audit])
        if ids:
            self._invalidate(actor.tenant_id, ids, f"forget:{reason}", strict=True)
            self._emit("memory.forgotten", actor.tenant_id, None, now,
                       {"memory_ids": ids, "reason": reason, "hard": hard, "audit_id": audit_id})
        return ForgetResult(affected=len(ids), audit_id=audit_id, memory_ids=ids, hard=hard)

    def end_task(self, actor: MemoryActor, task_id: str) -> ForgetResult:
        """Working memory expires at task end (docs/07 §9 TTL)."""
        return self.forget(actor, SelectTask(task_id), "expiry", True)

    # ================================================================== feedback / outcome
    def feedback(self, actor: MemoryActor, retrieval_id: str, memory_id: str, signal: FeedbackSignal) -> None:
        if self.store.get_retrieval(actor.tenant_id, retrieval_id) is None:
            raise MemoryError("NOT_FOUND", f"Unknown retrieval {retrieval_id}")
        self.store.apply(actor.tenant_id, [SetFeedback(retrieval_id=retrieval_id, memory_id=memory_id, signal=signal)])
        if signal != "wrong":
            return
        wrong = {u.retrieval_id for u in self.store.list_usage(actor.tenant_id, memory_id=memory_id)
                 if u.feedback == "wrong"}
        if len(wrong) < self.wrong_threshold:
            return
        row = self.store.get_current(actor.tenant_id, memory_id)
        if row is None or row.forgotten_at:
            return
        sys = self.system_actor(actor)
        if row.lifecycle_status in (LifecycleStatus.CANDIDATE, LifecycleStatus.OBSERVED):
            self.transition(sys, memory_id, LifecycleStatus.REJECTED,
                            reason=f"rejected after {len(wrong)} 'wrong' feedback signals")
        elif row.lifecycle_status in INJECTABLE_STATUSES:
            if row.authoritative_source is not None and self.verifier is not None:
                self._revalidate_rows(sys, [row])
            else:
                self.dispute(sys, memory_id, f"disputed by {len(wrong)} 'wrong' feedback signals")

    def dispute(self, actor: MemoryActor, memory_id: str, reason: str) -> bool:
        """Mark an injected validated/approved memory `disputed` and switch it to shadow (it stays retrievable for
        A/B measurement but is no longer injected). Used by 'wrong' feedback and by the learning-effectiveness check.
        Returns True when the memory changed."""
        row = self.store.get_current(actor.tenant_id, memory_id)
        if row is None or row.forgotten_at or row.lifecycle_status not in INJECTABLE_STATUSES:
            return False
        if row.injection_mode != InjectionMode.INJECT or "disputed" in row.flags:
            return False
        self._commit(actor, row, {"injection_mode": InjectionMode.SHADOW, "flags": [*row.flags, "disputed"]},
                     ChangeInfo(by=actor.principal, reason=reason, kind="update"),
                     [self.audit_op(actor, "update", [memory_id], "disputed → shadow", {"reason": reason})])
        self._invalidate(actor.tenant_id, [memory_id], "disputed")
        return True

    # ================================================================== scope promotion (learning)
    def promote_scope(self, actor: MemoryActor, memory_id: str, to_scope: MemoryScope | str = MemoryScope.TENANT,
                      reason: str = "", evidence_refs: Sequence[str | EvidenceRefInput] = (), *,
                      redacted_text: str | None = None, redacted_content: Any = None) -> MemoryUnit:
        """Project → organization (tenant) promotion of a validated/approved memory by a human: a NEW tenant-scope
        memory (validated, same evidence, `derived_from` the source) after a project-identifier leakage check.
        See msn_ai.learning.promote."""
        from msn_ai.learning.promote import promote_scope

        return promote_scope(self, actor, memory_id, to_scope, reason, evidence_refs, redacted_text=redacted_text,
                             redacted_content=redacted_content)

    def record_outcome(self, actor: MemoryActor, retrieval_id: str, outcome: TaskOutcome) -> None:
        """Task outcome for a retrieval (memory utility A/B: inject vs shadow)."""
        self.store.apply(actor.tenant_id, [SetOutcome(retrieval_id=retrieval_id, outcome=outcome)])

    def record_task_outcome(self, actor: MemoryActor, task_id: str, outcome: TaskOutcome,
                            retrieval_ids: Sequence[str] = (),
                            feedback: dict[str, FeedbackSignal] | None = None) -> list[str]:
        """Learning-loop hook at task end (CaptureTaskEnd): the outcome is recorded on every retrieval that served the
        task — the explicit `retrieval_ids` (context package telemetry / episode) plus the retrievals logged for the
        task (`task_contract_ref` = `task_id` or `task_id@contract_hash`). Optional per-memory feedback signals are
        applied to those retrievals. Tenant-scoped (the actor's tenant only); unknown ids are skipped. Returns the
        retrieval ids updated."""
        known = {r.retrieval_id: r for r in self.store.list_retrievals(actor.tenant_id)}
        ids = [rid for rid in dict.fromkeys(retrieval_ids) if rid in known]
        if task_id:
            ids += [rid for rid, r in known.items() if rid not in ids and r.task_id
                    and (r.task_id == task_id or r.task_id.startswith(f"{task_id}@"))]
        for rid in ids:
            self.record_outcome(actor, rid, outcome)
        for memory_id, signal in (feedback or {}).items():
            for rid in ids:
                if any(u.memory_id == memory_id for u in self.store.list_usage(actor.tenant_id, retrieval_id=rid)):
                    self.feedback(actor, rid, memory_id, signal)
        return ids

    # ================================================================== explain
    def explain(self, actor: MemoryActor, memory_id: str) -> ProvenanceTrail:
        cur = self.must_get(actor, memory_id)
        versions = self.store.list_versions(actor.tenant_id, memory_id)
        evidence = self.store.list_evidence(actor.tenant_id, memory_id)
        links = self.store.list_links(actor.tenant_id, memory_id)
        usage = self.store.list_usage(actor.tenant_id, memory_id=memory_id)
        retrievals = {rid: r for rid in dict.fromkeys(u.retrieval_id for u in usage)
                      if (r := self.store.get_retrieval(actor.tenant_id, rid)) is not None}
        first = versions[0] if versions else cur
        approved = next((v for v in versions if v.lifecycle_status == LifecycleStatus.APPROVED), None)
        chain = self.supersede_chain(actor, memory_id)
        idx = chain.index(memory_id)
        return ProvenanceTrail(
            memory_id=memory_id, current_version=cur.version, tenant_id=cur.tenant_id,
            created_by=first.provenance.created_by, agent_run_id=first.provenance.agent_run_id,
            task_id=first.provenance.task_id, method=first.provenance.method, created_at=first.created_at,
            evidence=[TrailEvidence(evidence_id=e.evidence_id, source_kind=e.source_kind, added_at=e.added_at,
                                    added_by=e.added_by, withdrawn_at=e.withdrawn_at, withdraw_reason=e.withdraw_reason)
                      for e in evidence],
            support_count=cur.support_count,
            history=[TrailHistory(version=v.version, lifecycle_status=v.lifecycle_status, at=v.updated_at,
                                  by=v.change.by, reason=v.change.reason, kind=v.change.kind) for v in versions],
            approved_by=approved.change.by if approved else None, supersedes=chain[:idx], superseded_by=chain[idx + 1:],
            links=[TrailLink(from_id=x.from_id, to_id=x.to_id, relation=x.relation) for x in links],
            usage=[TrailUsage(retrieval_id=u.retrieval_id, mode=u.mode,
                              principal=retrievals[u.retrieval_id].principal if u.retrieval_id in retrievals else None,
                              role=retrievals[u.retrieval_id].role if u.retrieval_id in retrievals else None,
                              agent_run_id=retrievals[u.retrieval_id].agent_run_id
                              if u.retrieval_id in retrievals else None,
                              at=retrievals[u.retrieval_id].created_at if u.retrieval_id in retrievals else None,
                              feedback=u.feedback) for u in usage],
        )

    # ================================================================== revalidation & maintenance
    def resolve_profile(self, tenant_id: str, role: AgentRole, profile_id: str | None = None,
                        task_type: str = "default") -> RequirementProfile:
        """Requirement profile for a retrieval. An exact `name@version` is honoured as pinned (including an adopted
        version); a bare name / the role default resolves to the Loop C-ADOPTED version of that profile when one is
        active and newer than the built-in one (`profile_overlay`), else to the registry's latest active version."""
        if profile_id and "@" in profile_id:
            return self.engine.profile_for(tenant_id, profile_id)
        base = self.profiles.get(profile_id) if profile_id else self.profiles.for_role(role, task_type)
        if self.profile_overlay is None:
            return base
        try:
            adopted = self.profile_overlay(tenant_id, base.name)
        except Exception as exc:  # noqa: BLE001 - overlay unavailable → built-in profile
            log.warning("memory profile overlay unavailable (%s/%s): %s", tenant_id, base.name, exc)
            return base
        if adopted is not None and adopted.role == base.role and adopted.version > base.version:
            return adopted
        return base

    def on_authoritative_source_changed(self, actor: MemoryActor, kind: str, ref: str) -> RevalidationReport:
        """Revalidation hook: the authoritative source changed (e.g. a commit touched package.json)."""
        rows = self.store.query(actor.tenant_id, UnitFilter(source_ref=(kind, ref), statuses=list(ACTIVE_STATUSES)))
        return self._revalidate_rows(actor, rows)

    def _revalidate_rows(self, actor: MemoryActor, rows: list[MemoryRow]) -> RevalidationReport:
        report = RevalidationReport()
        if self.verifier is None:
            report.unavailable = [r.memory_id for r in rows]
            return report
        now = self.now()
        for row in rows:
            report.checked += 1
            res = self.verifier.check(tenant_id=actor.tenant_id, memory=self.to_unit(row))
            if res.verdict == "consistent":
                rule, _ = retention_for(row.form, row.domain, self.retention)
                ch: dict[str, Any] = {"last_validated_at": now}
                if rule.revalidate_days is not None:
                    ch["revalidate_at"] = add_days(now, rule.revalidate_days)
                extra: list[StoreOp] = [AddEvidence(rows=self._evidence_rows(
                    actor, row.memory_id, [EvidenceRefInput(evidence_id=res.evidence_id, source_kind="repo")], now))] \
                    if res.evidence_id else []
                self._commit(actor, row, ch, ChangeInfo(by=actor.principal, reason="revalidated against authoritative "
                                                                                   "source", kind="revalidate"), extra)
                report.consistent.append(row.memory_id)
            elif res.verdict == "inconsistent":
                self.invalidate_stale(actor, row, res.detail or "authoritative source changed", res.evidence_id)
                report.invalidated.append(row.memory_id)
            else:
                report.unavailable.append(row.memory_id)
        return report

    def sweep(self, actor: MemoryActor, as_of: str | None = None) -> SweepReport:
        """Periodic maintenance for one tenant (docs/07 §9): TTL expiry, due revalidation, decay → archive of unused
        learning memory, rejection of stale candidates."""
        now = norm_iso(as_of) if as_of else self.now()
        sys = self.system_actor(actor)
        report = SweepReport()
        expired = self.store.query(actor.tenant_id, UnitFilter(
            expired_at=now, statuses=[*ACTIVE_STATUSES, LifecycleStatus.REJECTED, LifecycleStatus.RETIRED]))
        hard_ids = [r.memory_id for r in expired if r.form in (MemoryForm.SENSORY, MemoryForm.WORKING)]
        soft_ids = [r.memory_id for r in expired if r.memory_id not in hard_ids]
        if hard_ids:
            report.expired.extend(self.forget(sys, SelectIds(hard_ids), "expiry", True).memory_ids)
        if soft_ids:
            report.expired.extend(self.forget(sys, SelectIds(soft_ids), "expiry", False).memory_ids)
        due = [r for r in self.store.query(actor.tenant_id, UnitFilter(revalidate_due=now,
                                                                       statuses=list(ACTIVE_STATUSES)))
               if r.authoritative_source is not None]
        if due:
            report.revalidation = self._revalidate_rows(sys, due)
        for domain, rule in self.retention.by_domain.items():
            if rule.archive_after_days is not None:
                for r in self.store.query(actor.tenant_id, UnitFilter(
                        domains=[domain], statuses=list(ACTIVE_STATUSES),
                        unused_since=add_days(now, -rule.archive_after_days))):
                    to = LifecycleStatus.RETIRED if r.lifecycle_status in INJECTABLE_STATUSES else LifecycleStatus.REJECTED
                    self._commit(sys, r, {"lifecycle_status": to}, ChangeInfo(
                        by=sys.principal, reason=f"archived: unused for {rule.archive_after_days} days", kind="decay"),
                        [self.audit_op(sys, "transition", [r.memory_id], "decay archive",
                                       {"from": r.lifecycle_status.value, "to": to.value})])
                    report.archived.append(r.memory_id)
            if rule.decay_after_days is not None:
                for r in self.store.query(actor.tenant_id, UnitFilter(
                        domains=[domain], statuses=list(INJECTABLE_STATUSES),
                        unused_since=add_days(now, -rule.decay_after_days))):
                    if r.injection_mode != InjectionMode.INJECT:
                        continue
                    self._commit(sys, r, {"injection_mode": InjectionMode.SHADOW,
                                          "flags": list(dict.fromkeys([*r.flags, "decayed"]))},
                                 ChangeInfo(by=sys.principal, reason=f"decayed: unused for {rule.decay_after_days} days",
                                            kind="decay"))
                    report.decayed.append(r.memory_id)
        for r in self.store.query(actor.tenant_id, UnitFilter(
                statuses=[LifecycleStatus.CANDIDATE, LifecycleStatus.OBSERVED],
                created_before=add_days(now, -self.retention.candidate_max_age_days))):
            if r.form == MemoryForm.WORKING:
                continue
            self._commit(sys, r, {"lifecycle_status": LifecycleStatus.REJECTED}, ChangeInfo(
                by=sys.principal, reason=f"not validated within {self.retention.candidate_max_age_days} days",
                kind="transition"), [self.audit_op(sys, "transition", [r.memory_id], "stale candidate",
                                                   {"from": r.lifecycle_status.value, "to": "rejected"})])
            report.rejected_stale.append(r.memory_id)
        gone = [*report.archived, *report.rejected_stale]
        if gone:
            self._invalidate(actor.tenant_id, gone, "sweep")
        return report

    # ================================================================== engine actions (conflicts / staleness)
    def resolve_winner(self, actor: MemoryActor, winner: MemoryRow, losers: list[MemoryRow],
                       evidence_id: str | None) -> MemoryRow:
        sys = self.system_actor(actor)
        now = self.now()
        ev_id = evidence_id or f"ev_srcverify_{hash_object({'m': winner.memory_id, 'v': winner.version, 'at': now})[:16]}"
        ev = EvidenceRefInput(evidence_id=ev_id, source_kind="repo")
        if winner.lifecycle_status in (LifecycleStatus.CANDIDATE, LifecycleStatus.OBSERVED):
            try:
                self.transition(sys, winner.memory_id, LifecycleStatus.VALIDATED, [ev],
                                "matches authoritative source (conflict resolution)")
            except MemoryError:
                self.store.apply(actor.tenant_id, [AddEvidence(rows=self._evidence_rows(sys, winner.memory_id, [ev], now))])
        else:
            self.store.apply(actor.tenant_id, [AddEvidence(rows=self._evidence_rows(sys, winner.memory_id, [ev], now))])
        w = self._must_current(actor.tenant_id, winner.memory_id)
        for loser in losers:
            lr = self.store.get_current(actor.tenant_id, loser.memory_id)
            if lr is None:
                continue
            if (lr.lifecycle_status in INJECTABLE_STATUSES and w.lifecycle_status in INJECTABLE_STATUSES
                    and ms(lr.valid_from) <= ms(w.valid_from)):
                self.supersede(sys, lr.memory_id, w.memory_id, "authoritative source matches newer memory")
            else:
                to = LifecycleStatus.REJECTED if can_transition(lr.lifecycle_status, LifecycleStatus.REJECTED) \
                    else retirement_status(lr.lifecycle_status)
                if to is not None:
                    self.transition(sys, lr.memory_id, to,
                                    reason=f"contradicted by authoritative source (winner {w.memory_id})")
            self.store.apply(actor.tenant_id, [AddLink(link=LinkRow(
                tenant_id=actor.tenant_id, from_id=w.memory_id, to_id=lr.memory_id,
                relation=MemoryRelation.CONTRADICTS, created_at=now))])
        self._emit("memory.conflict_detected", actor.tenant_id, w.memory_id, now, {
            "subject": w.subject, "winner": w.memory_id, "losers": [x.memory_id for x in losers],
            "resolution": "source_match"})
        return self._must_current(actor.tenant_id, w.memory_id)

    def mark_contradicted(self, actor: MemoryActor, rows: list[MemoryRow], subject: str) -> None:
        now = self.now()
        ops: list[StoreOp] = []
        for a in range(len(rows)):
            for b in range(a + 1, len(rows)):
                ops.append(AddLink(link=LinkRow(tenant_id=actor.tenant_id, from_id=rows[a].memory_id,
                                                to_id=rows[b].memory_id, relation=MemoryRelation.CONTRADICTS,
                                                created_at=now)))
        ops.append(self.audit_op(self.system_actor(actor), "conflict.contradicted", [r.memory_id for r in rows],
                                 f"no memory matches the authoritative source for '{subject}'"))
        self.store.apply(actor.tenant_id, ops)
        self._emit("memory.conflict_detected", actor.tenant_id, None, now, {
            "subject": subject, "memory_ids": [r.memory_id for r in rows], "resolution": "contradicted",
            "unknown": True})

    def invalidate_stale(self, actor: MemoryActor, row: MemoryRow, detail: str, evidence_id: str | None) -> None:
        cur = self.store.get_current(actor.tenant_id, row.memory_id)
        if cur is None:
            return
        to = LifecycleStatus.RETIRED if can_transition(cur.lifecycle_status, LifecycleStatus.RETIRED) \
            else retirement_status(cur.lifecycle_status)
        sys = self.system_actor(actor)
        if to is not None:
            self._commit(sys, cur, {"lifecycle_status": to}, ChangeInfo(by=sys.principal, reason=f"stale: {detail}",
                                                                        kind="revalidate"),
                         [self.audit_op(sys, "transition", [cur.memory_id], f"stale: {detail}",
                                        {"from": cur.lifecycle_status.value, "to": to.value,
                                         "evidence_id": evidence_id})])
        self._emit("memory.revalidated", actor.tenant_id, cur.memory_id, self.now(),
                   {"verdict": "inconsistent", "detail": detail, "to": to.value if to else None})
        self._invalidate(actor.tenant_id, [cur.memory_id], "stale")

    # ================================================================== profiles persistence
    def publish_profiles(self, tenant_id: str = "global_msn") -> int:
        """Persist the code-defined requirement profiles into memory.requirement_profiles (audit / replay)."""
        recs = [ProfileRecord(tenant_id=tenant_id, profile_id=p.name, version=p.version,
                              definition=p.model_dump(mode="json"), status=p.status) for p in self.profiles.list()]
        self.store.save_profiles(tenant_id, recs)
        return len(recs)

    # ================================================================== helpers
    def now(self) -> str:
        return to_iso(self.clock.now())

    def system_actor(self, actor: MemoryActor) -> MemoryActor:
        return MemoryActor(tenant_id=actor.tenant_id, project_id=actor.project_id, principal=SYSTEM_PRINCIPAL,
                           role=actor.role)

    def _project_for(self, actor: MemoryActor, scope: MemoryScope) -> str | None:
        if scope == MemoryScope.GLOBAL_MSN:
            raise MemoryError("FORBIDDEN", "global_msn memories are created only by the MSN platform pipeline "
                                           "(not via tenant writes)")
        if scope == MemoryScope.TENANT:
            return None
        if not actor.project_id:
            if scope == MemoryScope.PROJECT:
                raise MemoryError("INVALID_INPUT", "scope 'project' requires actor.project_id")
            return None
        return actor.project_id

    def must_get(self, actor: MemoryActor, memory_id: str) -> MemoryRow:
        """Visibility (tenant via store, project, role, classification). Invisible → NOT_FOUND (no existence leak)."""
        row = self.store.get_current(actor.tenant_id, memory_id)
        nf = MemoryError("NOT_FOUND", f"Memory {memory_id} not found")
        if row is None or row.tenant_id != actor.tenant_id:
            raise nf
        if row.project_id is not None and actor.project_id is not None and row.project_id != actor.project_id:
            raise nf
        if row.project_id is not None and actor.project_id is None and is_agent_actor(actor):
            raise nf
        if is_agent_actor(actor):
            if row.access_roles and actor.role not in row.access_roles:
                raise nf
            if row.scope == MemoryScope.AGENT and row.provenance.created_by != actor.principal \
                    and actor.role not in row.access_roles:
                raise nf
            if CLASSIFICATION_RANK[row.classification] > CLASSIFICATION_RANK[
                    self.role_clearance.get(actor.role, Classification.INTERNAL)]:
                raise nf
        return row

    def _must_current(self, tenant_id: str, memory_id: str) -> MemoryRow:
        r = self.store.get_current(tenant_id, memory_id)
        if r is None:
            raise MemoryError("NOT_FOUND", f"Memory {memory_id} not found")
        return r

    def _next_row(self, cur: MemoryRow, changes: dict[str, Any], change: ChangeInfo, now: str) -> MemoryRow:
        data = cur.model_dump()
        data.update(changes)
        data.update(version=cur.version + 1, updated_at=now, change=change)
        if "embedding" not in changes:
            data["embedding"] = "carry"
        return MemoryRow.model_validate(data)

    def _commit(self, actor: MemoryActor, cur: MemoryRow, changes: dict[str, Any], change: ChangeInfo,
                extra: Sequence[StoreOp] = ()) -> MemoryRow:
        nxt = self._next_row(cur, changes, change, self.now())
        self.store.apply(actor.tenant_id, [InsertVersion(row=nxt, expected_prev_version=cur.version), *extra])
        return self._must_current(actor.tenant_id, cur.memory_id)

    def audit_op(self, actor: MemoryActor, action: str, memory_ids: list[str], reason: str,
                 detail: dict[str, Any] | None = None) -> Audit:
        return Audit(entry=AuditEntry(tenant_id=actor.tenant_id, audit_id=self.ids.next("aud"), action=action,
                                      principal=actor.principal, role=actor.role.value, memory_ids=list(memory_ids),
                                      reason=reason, detail=detail or {}, at=self.now()))

    def _evidence_rows(self, actor: MemoryActor, memory_id: str, refs: Sequence[EvidenceRefInput],
                       at: str) -> list[EvidenceRow]:
        return [EvidenceRow(tenant_id=actor.tenant_id, memory_id=memory_id, evidence_id=e.evidence_id,
                            source_kind=e.source_kind, added_by=actor.principal, added_at=at) for e in refs]

    def _embed_row(self, subject: str, text: str, cue: str | None, action: str | None) -> list[float] | None:
        vecs = self.embedder.embed([index_text(subject, cue, action, text)])
        v = vecs[0] if vecs else None
        return v if v and any(x != 0 for x in v) else None

    def _invalidate(self, tenant_id: str, memory_ids: list[str], reason: str, *, strict: bool = False) -> None:
        """Notify every cache. `strict` (forget/erasure): a failing cache raises so the caller knows a copy may
        survive. Otherwise (update/supersede/retire) the failure is logged; caches queue and replay the invalidation."""
        errors: list[BaseException] = []
        for inv in self.invalidators:
            try:
                inv.invalidate(tenant_id=tenant_id, memory_ids=memory_ids, reason=reason)
            except Exception as exc:  # noqa: BLE001
                log.warning("cache invalidation via %s failed (%s): %s", type(inv).__name__, reason, exc)
                errors.append(exc)
        if strict and errors:
            raise errors[0]

    def _emit(self, t: MemoryEventType, tenant_id: str, memory_id: str | None, at: str,
              payload: dict[str, Any]) -> None:
        if self.events is not None:
            self.events.emit(MemoryEvent(type=t, tenant_id=tenant_id, memory_id=memory_id, at=at, payload=payload))

    def to_unit(self, row: MemoryRow, evidence: Sequence[EvidenceRow] = ()) -> MemoryUnit:
        data = row.model_dump(include=set(MemoryUnit.model_fields) - {"evidence"})
        data["evidence"] = [EvidenceView(evidence_id=e.evidence_id, source_kind=e.source_kind,
                                         withdrawn_at=e.withdrawn_at) for e in evidence]
        return MemoryUnit.model_validate(data)

    def view(self, row: MemoryRow) -> MemoryUnit:
        return self.to_unit(row, self.store.list_evidence(row.tenant_id, row.memory_id))


__all__ = [
    "INDEPENDENT_EVIDENCE_KINDS",
    "LLM_PROPOSED_FLAG",
    "MemoryManager",
    "RevalidationReport",
    "SweepReport",
    "WithdrawResult",
    "check_learning_content",
    "normalize_evidence",
    "render_text",
]
