"""Consolidation Engine (docs/07 §8): Experience → Knowledge → Skill, under control.

 1 Cluster episodic/failure/negative memories by normalised signature/subject + embedding similarity (union-find)
 2 Link (Zettelkasten, A-Mem): `similar` chain between episodes, `part_of_pattern` to the pattern
 3 Pattern: rule-based (no free LLM summarisation) → `learning` CANDIDATE referencing its source episodes
 5 Propose: procedural SkillProposal (PR payload for the Git `msn-skills` repo), recorded `proposed` in skills_index
Constraints: never creates approved memory; one tenant only (global_msn refused); incremental (watermark) or batch.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from msn_ai.core.vocabulary import Trust

from .embedding import cosine
from .errors import MemoryError
from .governance.injection import estimate_tokens
from .ids import hash_object, ms
from .lifecycle import ACTIVE_STATUSES
from .store.memory_store import row_index_text
from .store.types import (
    AddLink,
    JobRecord,
    LinkRow,
    MemoryRow,
    ProjectExact,
    RecordJob,
    SkillRecord,
    StoreOp,
    UnitFilter,
    UpsertSkill,
)
from .text import tokenize
from .types import (
    ClusterReport,
    ConsolidationMode,
    ConsolidationReport,
    EvidenceRefInput,
    LifecycleStatus,
    MemoryActor,
    MemoryDomain,
    MemoryForm,
    MemoryKind,
    MemoryRelation,
    MemoryScope,
    SkillProposal,
    WriteInput,
)

if TYPE_CHECKING:
    from .manager import MemoryManager


@dataclass(frozen=True)
class ConsolidationOptions:
    min_cluster_size: int = 3
    #: cosine similarity for merging episodes with different signatures
    similarity_threshold: float = 0.55
    max_episodes: int = 2000


_SIG_STEPS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b"), "#"),
    (re.compile(r"\b(?:t|task|wi|ar|pr|mem)[-_]?\d+\b"), "#"),
    (re.compile(r"\b[0-9a-f]{7,40}\b"), "#"),
    (re.compile(r"\d+"), "#"),
    (re.compile(r"[^a-z#]+"), " "),
    (re.compile(r"(?:\s*#\s*)+"), " # "),
    (re.compile(r"\s+"), " "),
    (re.compile(r"^[\s#]+|[\s#]+$"), ""),
)


def normalize_signature(s: str) -> str:
    """Lowercase; mask ids, numbers, hashes and other variable parts."""
    out = s.lower()
    for rx, rep in _SIG_STEPS:
        out = rx.sub(rep, out)
    return out.strip()


def signature_of(r: MemoryRow) -> str:
    c = r.content
    raw = c["signature"] if isinstance(c, dict) and isinstance(c.get("signature"), str) else r.subject
    return normalize_signature(raw) or normalize_signature(r.subject) or r.subject.lower()


#: failure-attribution classes (msn_ai.verification.types.FailureClass values)
_FAILURE_CLASSES = frozenset({"SPEC", "CODE_COMPILE", "CODE_LOGIC", "TEST_DEFECT", "ENV", "DATA", "DEPENDENCY_API",
                              "TOOL", "POLICY", "MODEL", "BUDGET", "UNKNOWN"})


def is_success_episode(r: MemoryRow) -> bool:
    """Episodes written by the success-pattern@1 extractor (clustered separately from failure clusters)."""
    return isinstance(r.content, dict) and r.content.get("episode_kind") == "success_pattern"


def _slug(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:60] or "pattern"


class _UnionFind:
    def __init__(self, n: int) -> None:
        self.parent = list(range(n))

    def find(self, i: int) -> int:
        r = i
        while self.parent[r] != r:
            r = self.parent[r]
        while self.parent[i] != r:
            self.parent[i], i = r, self.parent[i]
        return r

    def union(self, a: int, b: int) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[max(ra, rb)] = min(ra, rb)


@dataclass
class _Pattern:
    text: str
    common_terms: list[str]
    successful_actions: list[str]
    failure_modes: list[str]
    task_ids: list[str]
    positive: int
    negative: int
    extra: dict[str, Any] = field(default_factory=dict)


class ConsolidationEngine:
    def __init__(self, manager: MemoryManager, options: ConsolidationOptions | None = None) -> None:
        self.m = manager
        self.o = options or ConsolidationOptions()

    def run(self, actor: MemoryActor, scope: MemoryScope, mode: ConsolidationMode) -> ConsolidationReport:
        store = self.m.store
        if scope == MemoryScope.GLOBAL_MSN:
            raise MemoryError("FORBIDDEN", "Cross-tenant (global) consolidation is not performed from tenant data")
        project_id = None if scope == MemoryScope.TENANT else actor.project_id
        if scope != MemoryScope.TENANT and not project_id:
            raise MemoryError("INVALID_INPUT", f"scope '{scope.value}' consolidation requires actor.project_id")
        started_at = self.m.now()
        job_id = self.m.ids.next("job")
        last = store.last_job(actor.tenant_id, scope.value, project_id) if mode == "incremental" else None

        base = UnitFilter(statuses=list(ACTIVE_STATUSES), project=ProjectExact(project_id) if project_id else None)
        by_id: dict[str, MemoryRow] = {}
        for r in store.query(actor.tenant_id, base.with_(forms=[MemoryForm.EPISODIC], limit=self.o.max_episodes)):
            by_id[r.memory_id] = r
        for r in store.query(actor.tenant_id, base.with_(
                domains=[MemoryDomain.FAILURE, MemoryDomain.NEGATIVE],
                forms=[MemoryForm.EPISODIC, MemoryForm.SEMANTIC, MemoryForm.SENSORY], limit=self.o.max_episodes)):
            by_id[r.memory_id] = r
        all_rows = sorted(by_id.values(), key=lambda r: r.memory_id)
        for r in all_rows:
            if r.tenant_id != actor.tenant_id:
                raise MemoryError("CROSS_TENANT", "Consolidation saw a row from another tenant")
        # success-pattern episodes (extractor success-pattern@1) are clustered separately from failure clusters
        success_rows = [r for r in all_rows if is_success_episode(r)]
        rows = [r for r in all_rows if not is_success_episode(r)]

        # 1 cluster: same signature ∪ embedding similarity ≥ threshold (deterministic union-find)
        sigs = [signature_of(r) for r in rows]
        vecs = self.m.embedder.embed([row_index_text(r) for r in rows]) if rows else []
        uf = _UnionFind(len(rows))
        first_by_sig: dict[str, int] = {}
        for idx, s in enumerate(sigs):
            f = first_by_sig.get(s)
            if f is None:
                first_by_sig[s] = idx
            else:
                uf.union(f, idx)
        for a in range(len(rows)):
            for b in range(a + 1, len(rows)):
                if uf.find(a) != uf.find(b) and cosine(vecs[a], vecs[b]) >= self.o.similarity_threshold:
                    uf.union(a, b)
        groups: dict[int, list[int]] = {}
        for idx in range(len(rows)):
            groups.setdefault(uf.find(idx), []).append(idx)

        report = ConsolidationReport(job_id=job_id, mode=mode, scanned=len(all_rows), clusters=[], links_created=0,
                                     learning_candidates=[], proposals=[])
        watermark = last.watermark if last and last.watermark else "1970-01-01T00:00:00.000Z"
        for r in all_rows:
            if ms(r.created_at) > ms(watermark):
                watermark = r.created_at
        sys = self.m.system_actor(actor).model_copy(update={"principal": "system:consolidation"})

        for members in groups.values():
            if len(members) < self.o.min_cluster_size:
                continue
            cluster = sorted((rows[i] for i in members), key=lambda r: (ms(r.valid_from), r.memory_id))
            if mode == "incremental" and last and last.watermark and \
                    not any(ms(r.created_at) > ms(last.watermark) for r in cluster):
                continue
            sig_count: dict[str, int] = {}
            for i in members:
                sig_count[sigs[i]] = sig_count.get(sigs[i], 0) + 1
            signature = min(sig_count.items(), key=lambda kv: (-kv[1], kv[0]))[0]
            member_ids = [r.memory_id for r in cluster]

            # 2 link: chain of `similar` links in time order (T1 ↔ T4 ↔ T8 …)
            now = self.m.now()
            link_ops: list[StoreOp] = [AddLink(link=LinkRow(
                tenant_id=actor.tenant_id, from_id=cluster[k].memory_id, to_id=cluster[k + 1].memory_id,
                relation=MemoryRelation.SIMILAR, created_at=now)) for k in range(len(cluster) - 1)]

            # 3 pattern (rule-based)
            pattern = self._derive_pattern(signature, cluster)
            evidence: dict[str, EvidenceRefInput] = {}
            for r in cluster:
                evidence[f"episode:{r.memory_id}"] = EvidenceRefInput(evidence_id=f"episode:{r.memory_id}",
                                                                      source_kind="memory_episode")
                for e in store.list_evidence(actor.tenant_id, r.memory_id):
                    if not e.withdrawn_at and e.evidence_id not in evidence:
                        evidence[e.evidence_id] = EvidenceRefInput(evidence_id=e.evidence_id, source_kind=e.source_kind)
            subject = f"pattern:{signature}"
            content = {
                **self._pattern_record(signature, cluster, pattern, scope=scope if project_id else MemoryScope.TENANT),
                "signature": signature, "pattern": pattern.text, "episodes": member_ids, "task_ids": pattern.task_ids,
                "common_factors": pattern.common_terms, "successful_actions": pattern.successful_actions,
                "failure_modes": pattern.failure_modes,
                "counts": {"episodes": len(cluster), "positive": pattern.positive, "negative": pattern.negative},
            }
            untrusted_source = any(r.trust_level == Trust.UNTRUSTED for r in cluster)
            existing_l = store.query(actor.tenant_id, UnitFilter(
                subjects=[subject], domains=[MemoryDomain.LEARNING], statuses=list(ACTIVE_STATUSES),
                project=ProjectExact(project_id) if project_id else None))
            existing = existing_l[0] if existing_l else None
            if existing is not None and existing.lifecycle_status in (LifecycleStatus.CANDIDATE,
                                                                      LifecycleStatus.OBSERVED):
                prev = existing.content if isinstance(existing.content, dict) else {}
                if prev.get("episodes") != member_ids:
                    self.m.update(sys, existing.memory_id, existing.version, {"content": content, "text": pattern.text},
                                  f"consolidation {job_id}: cluster grew to {len(cluster)}")
                    self.m.add_evidence(sys, existing.memory_id, list(evidence.values()))
                learning_id = existing.memory_id
            else:
                created = self.m.write(WriteInput(
                    actor=sys,
                    idempotency_key=f"consolidation:{actor.tenant_id}:{project_id or '-'}:"
                                    f"{hash_object({'signature': signature, 'memberIds': member_ids})}",
                    form=MemoryForm.SEMANTIC, domain=MemoryDomain.LEARNING,
                    scope=scope if project_id else MemoryScope.TENANT, subject=subject, content=content,
                    text=pattern.text,
                    kind=MemoryKind.CAUTION if pattern.negative > pattern.positive else MemoryKind.POSITIVE,
                    cue=f"Task matches '{signature}'",
                    action=pattern.successful_actions[0] if pattern.successful_actions else None,
                    evidence_refs=list(evidence.values()),
                    source_trust=Trust.UNTRUSTED if untrusted_source else Trust.INTERNAL,
                    confidence=min(0.9, 0.3 + 0.1 * len(cluster))))
                if created.lifecycle_status == LifecycleStatus.APPROVED:
                    raise MemoryError("INVALID_INPUT", "consolidation must never create approved memory")
                learning_id = created.memory_id
                if existing is not None:
                    link_ops.append(AddLink(link=LinkRow(tenant_id=actor.tenant_id, from_id=learning_id,
                                                         to_id=existing.memory_id, relation=MemoryRelation.REFINES,
                                                         created_at=now)))
            for r in cluster:
                link_ops.append(AddLink(link=LinkRow(tenant_id=actor.tenant_id, from_id=r.memory_id, to_id=learning_id,
                                                     relation=MemoryRelation.PART_OF_PATTERN, created_at=now)))

            # 5 propose a playbook PR (procedural memory lives in Git; consolidation only proposes)
            proposal = self._proposal(actor.tenant_id, signature, learning_id, member_ids, pattern)
            link_ops.append(UpsertSkill(skill=SkillRecord(
                tenant_id=actor.tenant_id, skill_id=proposal.skill_id, version=proposal.version,
                tenant_scope=actor.tenant_id, git_ref=f"refs/heads/{proposal.branch}",
                signature=hash_object(proposal.body), description=proposal.title,
                entry_tokens=estimate_tokens(proposal.body), health={"proposal": proposal.model_dump(mode="json")},
                status="proposed", created_at=now)))
            link_ops.append(self.m.audit_op(sys, "consolidate.pattern", [learning_id, *member_ids],
                                            f"pattern '{signature}'", {"job_id": job_id,
                                                                       "proposal_id": proposal.proposal_id}))
            store.apply(actor.tenant_id, link_ops)
            self.m._emit("skill.proposed", actor.tenant_id, learning_id, now,
                         {"proposal_id": proposal.proposal_id, "skill_id": proposal.skill_id})
            report.links_created += sum(1 for o in link_ops if isinstance(o, AddLink))
            report.learning_candidates.append(learning_id)
            report.proposals.append(proposal)
            report.clusters.append(ClusterReport(signature=signature, memory_ids=member_ids,
                                                 learning_memory_id=learning_id, proposal_id=proposal.proposal_id))

        self._consolidate_successes(actor, scope, project_id, mode, last, success_rows, report, sys, job_id)

        store.apply(actor.tenant_id, [RecordJob(job=JobRecord(
            tenant_id=actor.tenant_id, job_id=job_id, scope=scope.value, project_id=project_id, mode=mode,
            watermark=watermark, report={"scanned": report.scanned, "clusters": len(report.clusters),
                                         "learning_candidates": report.learning_candidates,
                                         "proposals": [p.proposal_id for p in report.proposals]},
            started_at=started_at, finished_at=self.m.now()))])
        return report

    # ------------------------------------------------------------------ structured learning records
    @staticmethod
    def _pattern_record(signature: str, cluster: list[MemoryRow], p: _Pattern, *, scope: MemoryScope) -> dict[str, Any]:
        """LearningRecord fields (msn_ai.learning.record) for a failure/mixed cluster: kind `failure` when no episode
        succeeded, `pattern` otherwise; root cause from the episodes' attributed root cause, else the signature."""
        from msn_ai.learning.record import LearningKind, LearningRecord

        def field_of(r: MemoryRow, *keys: str) -> str | None:
            c = r.content if isinstance(r.content, dict) else {}
            for k in keys:
                v = c.get(k)
                if isinstance(v, str) and v.strip():
                    return v.strip()
            return None

        causes = [c for r in cluster if (c := field_of(r, "root_cause", "rootCause"))]
        classes = [c.upper() for r in cluster if (c := field_of(r, "failure_class", "failure_type", "cls"))]
        roles = list(dict.fromkeys(c for r in cluster if (c := field_of(r, "role"))))
        kind = LearningKind.FAILURE if p.positive == 0 else LearningKind.PATTERN
        failure_type = max(set(classes), key=classes.count) if classes else ("UNKNOWN" if p.negative else None)
        rec = LearningRecord.model_validate({
            "learning_id": f"LEARN-PAT-{hash_object({'signature': signature})[:10].upper()}",
            "learning_kind": kind.value, "title": f"Recurring pattern: {signature}"[:300],
            "failure_type": failure_type if failure_type in _FAILURE_CLASSES else ("UNKNOWN" if failure_type else None),
            "root_cause": (max(set(causes), key=causes.count) if causes else f"recurring signature '{signature}'"),
            "lesson": p.text[:3900], "correction": p.successful_actions[0] if p.successful_actions else None,
            "recommended_action": "; ".join(p.successful_actions[:3]) or None, "applicable_roles": roles,
            "confidence": min(0.9, 0.3 + 0.1 * len(cluster)),
            "scope": "tenant" if scope == MemoryScope.TENANT else "project",
            "source_memory_ids": [r.memory_id for r in cluster],
        })
        return rec.to_content()

    def _consolidate_successes(self, actor: MemoryActor, scope: MemoryScope, project_id: str | None,
                               mode: ConsolidationMode, last: JobRecord | None, rows: list[MemoryRow],
                               report: ConsolidationReport, sys: MemoryActor, job_id: str) -> None:
        """Cluster success-pattern episodes by exact signature (role + task type + areas) → `learning` candidate of
        kind `success` (rule-based, no LLM; never approved; no skill proposal)."""
        from msn_ai.learning.record import LearningKind, LearningRecord

        store = self.m.store
        groups: dict[str, list[MemoryRow]] = {}
        for r in rows:
            groups.setdefault(signature_of(r), []).append(r)
        for signature, members in sorted(groups.items()):
            if len(members) < self.o.min_cluster_size:
                continue
            cluster = sorted(members, key=lambda r: (ms(r.valid_from), r.memory_id))
            if mode == "incremental" and last and last.watermark and \
                    not any(ms(r.created_at) > ms(last.watermark) for r in cluster):
                continue
            member_ids = [r.memory_id for r in cluster]
            c0 = cluster[0].content if isinstance(cluster[0].content, dict) else {}
            role = str(c0.get("role") or "")
            task_type = str(c0.get("task_type") or "default")
            areas = [str(a) for a in c0.get("areas") or []]
            task_ids = list(dict.fromkeys(r.provenance.task_id for r in cluster if r.provenance.task_id))
            summaries = list(dict.fromkeys(s for r in cluster if isinstance(r.content, dict)
                                           and isinstance(s := r.content.get("summary"), str) and s.strip()))[:3]
            text = (f'Success pattern "{signature}": {len(cluster)} {role or "agent"} {task_type} tasks'
                    + (f" in {', '.join(areas)}" if areas else "") + " succeeded with evidence"
                    + (f" ({', '.join(task_ids)})" if task_ids else "") + "."
                    + (f" Summaries: {'; '.join(summaries)}." if summaries else "")
                    + f" Source episodes: {', '.join(member_ids)}.")
            rec = LearningRecord.model_validate({
                "learning_id": f"LEARN-SUC-{hash_object({'signature': signature})[:10].upper()}",
                "learning_kind": LearningKind.SUCCESS.value,
                "title": f"Recurring success: {role or 'agent'} {task_type}" + (f" in {', '.join(areas)}" if areas else ""),
                "lesson": text[:3900], "applicable_roles": [role] if role else [],
                "applicable_paths": [f"{a}/**" for a in areas if "/" in a or "." not in a],
                "confidence": min(0.9, 0.3 + 0.1 * len(cluster)),
                "scope": "project" if project_id else "tenant", "source_memory_ids": member_ids,
            })
            content = {**rec.to_content(), "signature": signature, "episodes": member_ids, "task_ids": task_ids,
                       "areas": areas, "counts": {"episodes": len(cluster), "positive": len(cluster), "negative": 0}}
            evidence: dict[str, EvidenceRefInput] = {}
            for r in cluster:
                evidence[f"episode:{r.memory_id}"] = EvidenceRefInput(evidence_id=f"episode:{r.memory_id}",
                                                                      source_kind="memory_episode")
                for e in store.list_evidence(actor.tenant_id, r.memory_id):
                    if not e.withdrawn_at and e.evidence_id not in evidence:
                        evidence[e.evidence_id] = EvidenceRefInput(evidence_id=e.evidence_id, source_kind=e.source_kind)
            subject = f"success-pattern:{signature}"[:200]
            now = self.m.now()
            link_ops: list[StoreOp] = [AddLink(link=LinkRow(
                tenant_id=actor.tenant_id, from_id=cluster[k].memory_id, to_id=cluster[k + 1].memory_id,
                relation=MemoryRelation.SIMILAR, created_at=now)) for k in range(len(cluster) - 1)]
            existing_l = store.query(actor.tenant_id, UnitFilter(
                subjects=[subject], domains=[MemoryDomain.LEARNING], statuses=list(ACTIVE_STATUSES),
                project=ProjectExact(project_id) if project_id else None))
            existing = existing_l[0] if existing_l else None
            if existing is not None and existing.lifecycle_status in (LifecycleStatus.CANDIDATE,
                                                                      LifecycleStatus.OBSERVED):
                prev = existing.content if isinstance(existing.content, dict) else {}
                if prev.get("episodes") != member_ids:
                    self.m.update(sys, existing.memory_id, existing.version, {"content": content, "text": text},
                                  f"consolidation {job_id}: success cluster grew to {len(cluster)}")
                    self.m.add_evidence(sys, existing.memory_id, list(evidence.values()))
                learning_id = existing.memory_id
            else:
                created = self.m.write(WriteInput(
                    actor=sys,
                    idempotency_key=f"consolidation:success:{actor.tenant_id}:{project_id or '-'}:"
                                    f"{hash_object({'signature': signature, 'memberIds': member_ids})}",
                    form=MemoryForm.SEMANTIC, domain=MemoryDomain.LEARNING,
                    scope=scope if project_id else MemoryScope.TENANT, subject=subject, content=content, text=text,
                    kind=MemoryKind.POSITIVE, cue=f"Task matches '{signature}'",
                    evidence_refs=list(evidence.values()),
                    source_trust=Trust.UNTRUSTED if any(r.trust_level == Trust.UNTRUSTED for r in cluster)
                    else Trust.INTERNAL, confidence=min(0.9, 0.3 + 0.1 * len(cluster))))
                if created.lifecycle_status == LifecycleStatus.APPROVED:
                    raise MemoryError("INVALID_INPUT", "consolidation must never create approved memory")
                learning_id = created.memory_id
                if existing is not None:
                    link_ops.append(AddLink(link=LinkRow(tenant_id=actor.tenant_id, from_id=learning_id,
                                                         to_id=existing.memory_id, relation=MemoryRelation.REFINES,
                                                         created_at=now)))
            for r in cluster:
                link_ops.append(AddLink(link=LinkRow(tenant_id=actor.tenant_id, from_id=r.memory_id, to_id=learning_id,
                                                     relation=MemoryRelation.PART_OF_PATTERN, created_at=now)))
            link_ops.append(self.m.audit_op(sys, "consolidate.success_pattern", [learning_id, *member_ids],
                                            f"success pattern '{signature}'", {"job_id": job_id}))
            store.apply(actor.tenant_id, link_ops)
            report.links_created += sum(1 for o in link_ops if isinstance(o, AddLink))
            report.learning_candidates.append(learning_id)
            report.clusters.append(ClusterReport(signature=signature, memory_ids=member_ids,
                                                 learning_memory_id=learning_id))

    @staticmethod
    def _derive_pattern(signature: str, cluster: list[MemoryRow]) -> _Pattern:
        doc_freq: dict[str, int] = {}
        for r in cluster:
            for t in set(tokenize(row_index_text(r))):
                doc_freq[t] = doc_freq.get(t, 0) + 1
        threshold = max(2, -(-len(cluster) // 2))
        common = [t for t, _ in sorted(((t, n) for t, n in doc_freq.items() if n >= threshold),
                                       key=lambda kv: (-kv[1], kv[0]))[:8]]

        def is_positive(r: MemoryRow) -> bool:
            return r.kind == MemoryKind.POSITIVE or (isinstance(r.content, dict) and r.content.get("outcome") == "success")

        def field_of(r: MemoryRow, *keys: str) -> str | None:
            c = r.content if isinstance(r.content, dict) else {}
            for k in keys:
                v = c.get(k)
                if isinstance(v, str) and v.strip():
                    return v.strip()
            return None

        positives = [r for r in cluster if is_positive(r)]
        negatives = [r for r in cluster if not is_positive(r)]
        actions = list(dict.fromkeys(a for r in positives if (a := r.action or field_of(r, "fix", "resolution", "action"))))[:5]
        modes = list(dict.fromkeys(r.cue or field_of(r, "root_cause", "rootCause", "error", "summary") or r.subject
                                   for r in negatives))[:5]
        task_ids = list(dict.fromkeys(r.provenance.task_id for r in cluster if r.provenance.task_id))
        parts = [
            f'Pattern "{signature}" recurred in {len(cluster)} episodes{f" ({chr(44).join(task_ids)})" if task_ids else ""}.',
            f"Recurring factors: {', '.join(common)}." if common else "",
            f"What worked: {'; '.join(actions)}." if actions else "",
            f"Failure modes: {'; '.join(modes)}." if modes else "",
            f"Source episodes: {', '.join(r.memory_id for r in cluster)}.",
        ]
        return _Pattern(text=" ".join(p for p in parts if p), common_terms=common, successful_actions=actions,
                        failure_modes=modes, task_ids=task_ids, positive=len(positives), negative=len(negatives))

    @staticmethod
    def _proposal(tenant_id: str, signature: str, learning_id: str, episode_ids: list[str], p: _Pattern) -> SkillProposal:
        s = _slug(signature)
        version = f"p-{hash_object({'episodeIds': episode_ids})[:8]}"
        when = f"- The task matches `{signature}`" + (f" or involves: {', '.join(p.common_terms)}." if p.common_terms
                                                      else ".")
        steps = [f"{k + 1}. {a}" for k, a in enumerate(p.successful_actions)] or \
            ["1. (no successful recovery recorded yet — investigate before codifying)"]
        body = "\n".join([
            f"# Playbook: {signature}", "",
            (f"> Proposed by consolidation from {len(episode_ids)} episodes. Requires review + held-out benchmark "
             "(Loop C) before adoption."), "",
            "## When to apply", when, "",
            "## Steps", *steps, "",
            "## Known failure modes", *([f"- {f}" for f in p.failure_modes] or ["- none recorded"]), "",
            "## Evidence", f"- learning memory: {learning_id}", *[f"- episode: {e}" for e in episode_ids], "",
        ])
        pr = "\n".join([
            f"## Proposed playbook `playbooks/{s}.md`", "",
            (f"Consolidation clustered **{len(episode_ids)} episodes** with signature `{signature}` "
             "(tenant-scoped, single tenant)."), "",
            "### Why", f"- Learning memory `{learning_id}` (lifecycle: candidate — never auto-approved).",
            *[f"- Source episode `{e}`" for e in episode_ids], "",
            "### Adoption gate (Loop C)",
            "- [ ] Human review of steps and failure modes",
            "- [ ] Held-out SE-Memory / benchmark run shows uplift without regression",
            "- [ ] Signed tag after merge; rollback = revert",
        ])
        return SkillProposal(
            proposal_id=f"sp_{hash_object({'tenantId': tenant_id, 's': s, 'version': version})[:16]}",
            tenant_id=tenant_id, skill_id=f"playbook/{s}", version=version, branch=f"proposals/{tenant_id}/{s}-{version}",
            path=f"playbooks/{s}.md", title=f"Playbook proposal: {signature}", body=body, pr_description=pr,
            learning_memory_id=learning_id, source_episode_ids=episode_ids, signature=signature)
