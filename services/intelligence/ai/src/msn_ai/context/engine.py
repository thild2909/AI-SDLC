"""Context Engine (S9) — docs/03 §11, docs/07 §7 step 7 and §10 `ContextEngine.assemble`.

Pipeline: resolve scope → collect (ports) → filter/dedupe → rank → compress (fidelity ledger) → budget →
package (reproducible digest, nonce excluded) → deliver (render per adapter instruction delivery).
"""
from __future__ import annotations

import json
import logging
import re
import secrets
from collections.abc import Callable
from typing import Any

from msn_ai.core.safety import DEFAULT_THRESHOLD, quarantine_note
from msn_ai.core.safety import scan as safety_scan
from msn_ai.core.telemetry import trace_context_assemble
from msn_ai.core.vocabulary import Trust
from msn_ai.memory.cache import MemoryCache
from msn_ai.memory.ids import Clock, IdGenerator, SystemClock, UlidIds, hash_object, parse_iso, sha256, to_iso

from .budget import Candidate, ContextError, Coster, Placed, SummarizeFn, allocate, fill_slot, truncate_to_fit
from .cold import ToolResultSummarizer, digest_tool_results, tool_source_ref
from .disclosure import route_references, rules_for_paths, skills_for_role, task_text
from .profiles import (
    DEFAULT_PROFILES,
    DYNAMIC_SLOTS,
    SLOT_PRIORITY,
    SLOTS,
    STATIC_SLOTS,
    ContextProfile,
    ProfileName,
    SlotName,
)
from .render import render
from .templates import (
    SOURCE_SLOTS,
    SYSTEM_SLOTS,
    ContextTemplate,
    SourceRule,
    derived_profile,
    slot_priority,
    source_of,
)
from .tokens import TokenEstimator, default_estimator
from .trust import frame, framing_for, neutralize
from .types import (
    AssembleInput,
    CodeProvider,
    ContextPackage,
    ContextSlot,
    ContextTelemetry,
    DroppedCandidate,
    FidelityEntry,
    GraphProvider,
    InstructionDelivery,
    KnowledgeProvider,
    MemoryRetriever,
    MemoryTelemetry,
    PackagedItem,
    RenderedPrompt,
    SlotTelemetry,
    SourceDoc,
    TaskSpec,
    Transform,
)

log = logging.getLogger(__name__)
INSTRUCTION_TRUST = frozenset({Trust.SYSTEM, Trust.APPROVED})
_NONCE_RE = re.compile(r"^[A-Za-z0-9]{8,64}$")
_TRUST_RANK = {Trust.SYSTEM: 0, Trust.APPROVED: 1, Trust.INTERNAL: 2, Trust.UNTRUSTED: 3}
_PROVIDER_SLOT: dict[str, SlotName] = {"code": "code", "graph": "graph", "memory": "memory", "knowledge": "knowledge"}
#: Slots whose content is scanned for prompt injection / jailbreaks (tool results, RAG code, KG facts, memory,
#: SDLC knowledge — ingested documents are untrusted input until a human approves them).
QUARANTINE_SLOTS: frozenset[str] = frozenset({"tools", "code", "graph", "memory", "knowledge"})
#: knowledge base each non-knowledge slot belongs to (docs/modules/knowledge.md: 5 KBs) and its SDLC domain, if any
_SLOT_KB: dict[str, tuple[str, str | None]] = {
    "policy": ("harness", None), "role": ("agent", None), "skills": ("agent", None), "references": ("agent", None),
    "rules": ("organization", "technical"), "project": ("project", "technical"), "task": ("project", "requirement"),
    "code": ("project", "codebase"), "graph": ("project", "architecture"), "tools": ("harness", None),
}


def _kb_tags(slot: str, domain: str | None) -> tuple[str | None, str | None]:
    """(kb, sdlc_domain) of a context item; memory items are classified by their memory domain."""
    if slot == "memory":
        from msn_ai.knowledge.kb.domains import domain_for_memory, kb_for_memory  # lazy: no import cycle

        sd = domain_for_memory(domain) if domain else None
        return str(kb_for_memory(domain or "", "project").value), sd.value if sd else None
    return _SLOT_KB.get(slot, (None, None))


def render_task(t: TaskSpec) -> str:
    lines = [f"Task {t.task_id}" + (f" (risk {t.risk_tier.value})" if t.risk_tier else ""), f"Goal: {t.goal}",
             "Acceptance criteria:"]
    lines += [f"- [{a.ac_id}] {a.statement}" for a in t.acceptance]
    if t.non_goals:
        lines.append("Non-goals:")
        lines += [f"- {n}" for n in t.non_goals]
    c = t.constraints
    if c is not None:
        if c.protected_paths:
            lines.append(f"Protected paths (do not modify): {', '.join(c.protected_paths)}")
        if c.ownership_paths:
            lines.append(f"Ownership paths (allowed scope): {', '.join(c.ownership_paths)}")
        if c.forbidden_actions:
            lines.append(f"Forbidden actions: {', '.join(c.forbidden_actions)}")
    return "\n".join(lines)


class ContextEngine:
    def __init__(self, *, memory: MemoryRetriever | None = None, code: CodeProvider | None = None,
                 graph: GraphProvider | None = None, estimator: TokenEstimator | None = None,
                 profiles: dict[ProfileName, ContextProfile] | None = None, nonce: Callable[[], str] | None = None,
                 clock: Clock | None = None, ids: IdGenerator | None = None,
                 summarizer: ToolResultSummarizer | None = None, package_cache: MemoryCache | None = None,
                 package_ttl_seconds: int = 3600, injection_threshold: float = DEFAULT_THRESHOLD,
                 knowledge: KnowledgeProvider | None = None, item_summarizer: Any = None) -> None:
        self.memory = memory
        #: optional msn_ai.context.summarize.ItemSummarizer: LLM summary of over-budget DATA items before truncation
        self.item_summarizer = item_summarizer
        #: SDLC knowledge (msn_ai.knowledge.kb): only domains the agent role may read (least privilege)
        self.knowledge = knowledge
        #: core.safety score at/above which tool/RAG/graph/memory content is quarantined (≤ 0 disables scanning)
        self.injection_threshold = injection_threshold
        self.code = code
        self.graph = graph
        self.est = estimator or default_estimator()
        self.profiles: dict[ProfileName, ContextProfile] = {**DEFAULT_PROFILES, **(profiles or {})}
        self.nonce = nonce or (lambda: secrets.token_hex(8))
        self.clock: Clock = clock or SystemClock()
        self.ids: IdGenerator = ids or UlidIds()
        self.summarizer = summarizer
        self.package_cache = package_cache
        self.package_ttl = package_ttl_seconds

    def profile(self, name: str) -> ContextProfile:
        p = self.profiles.get(name)  # type: ignore[call-overload]
        if p is None:
            raise ContextError("BAD_INPUT", f"unknown context profile '{name}'")
        assert isinstance(p, ContextProfile)
        return p

    @trace_context_assemble
    def assemble(self, i: AssembleInput) -> ContextPackage:
        # ---------- resolve scope & validate
        if i.token_budget <= 0:
            raise ContextError("BAD_INPUT", "token_budget must be a positive integer")
        if i.adapter_instruction_delivery == InstructionDelivery.NOT_DELIVERED:
            raise ContextError("POLICY_DENY", "adapter cannot deliver instructions; policy and role context would be "
                                              "lost", "Use an adapter with per_turn, session_snapshot, startup_additive "
                                                      "or first_user_prefix instruction delivery.")
        if not i.policy:
            raise ContextError("BAD_INPUT", "at least one system policy document is required")
        tpl = i.template
        prof = derived_profile(tpl, self.profile(tpl.profile)) if tpl else self.profile(i.context_profile)
        priority = slot_priority(tpl) if tpl else SLOT_PRIORITY
        nonce = self.nonce()
        if not _NONCE_RE.match(nonce):
            raise ContextError("INTERNAL", "envelope nonce must be 8-64 alphanumeric chars")
        reserve = max(int(i.token_budget * prof.reserve_share), min(prof.min_reserve_tokens, i.token_budget // 2))
        available = i.token_budget - reserve
        ledger: list[FidelityEntry] = []
        provider_errors: list[str] = []
        dropped: list[DroppedCandidate] = []
        touched = list(i.touched_paths)
        cands: list[Candidate] = []
        order = 0

        def add(*, source_ref: str, slot: SlotName, text: str, trust: Trust, version: str | None, required: bool,
                score: float, truncatable: bool, language: str | None = None, summary: str | None = None,
                note: str | None = None, transform: Transform | None = None, memory_id: str | None = None,
                why: str = "", domain: str | None = None, valid_from: str | None = None, status: str | None = None,
                turn: int | None = None, kb: str | None = None) -> None:
            nonlocal order
            if kb is not None:
                kb_tag, sdlc = kb, domain
            else:
                kb_tag, sdlc = _kb_tags(slot, domain)
            if slot in QUARANTINE_SLOTS and self.injection_threshold > 0:
                verdict = safety_scan(text)
                if verdict.flagged(self.injection_threshold):
                    # quarantine: keep the content, force the untrusted-data envelope, warn explicitly, record it
                    trust = Trust.UNTRUSTED
                    warning = quarantine_note(verdict)
                    note = f"{warning}\n{note}" if note else warning
                    tokens = self.est.estimate(text)
                    ledger.append(FidelityEntry(op="quarantine", slot=slot, source_refs=[source_ref],
                                                reason="injection_quarantine", tokens_before=tokens,
                                                tokens_after=tokens, detail=verdict.summary()))
            framing = framing_for(slot, trust)
            body = text
            if framing != "instruction":
                safe, n = neutralize(body, nonce)
                if n > 0:
                    ledger.append(FidelityEntry(op="neutralize", slot=slot, source_refs=[source_ref],
                                                reason="marker_neutralization", tokens_before=self.est.estimate(body),
                                                tokens_after=self.est.estimate(safe), detail=f"{n} marker(s) neutralized"))
                body = safe
            cands.append(Candidate(source_ref=source_ref, slot=slot, body=body, trust=trust, framing=framing,
                                   version=version, required=required, score=score, order=order,
                                   truncatable=truncatable, language=language, summary=summary, note=note,
                                   transform=transform, memory_id=memory_id, source=source_of(slot, domain, tpl),
                                   why=why, base_score=score, domain=domain, valid_from=valid_from, status=status,
                                   turn=turn, kb=kb_tag, sdlc_domain=sdlc))
            order += 1

        def provider_failed(name: str, e: BaseException) -> None:
            self._provider_failed(name, e, provider_errors, ledger)
            slot = _PROVIDER_SLOT[name]
            dropped.append(DroppedCandidate(source=source_of(slot, None, tpl), slot=slot, ref=f"provider://{name}",
                                            reason="provider_error", detail=str(e)[:300]))

        def enabled(*slots: SlotName) -> bool:
            """With a template, providers of disabled sources are not even called (no wasted retrieval)."""
            if tpl is None:
                return True
            return any(prof.shares.get(s, 0) > 0 for s in slots)

        def instruction_doc(slot: SlotName, d: SourceDoc, default_trust: Trust, default_required: bool, why: str) -> None:
            trust = d.trust or default_trust
            if trust not in INSTRUCTION_TRUST:
                raise ContextError("BAD_INPUT", f"{slot} document {d.ref} has trust '{trust.value}'; only "
                                                "system/approved content may be delivered as instructions")
            add(source_ref=d.ref, slot=slot, text=d.text, trust=trust, version=d.version,
                required=d.required if d.required is not None else default_required, score=1, truncatable=False,
                language=d.language, why=why)

        # ---------- collect: static (cacheable prefix)
        for d in i.policy:
            instruction_doc("policy", d, Trust.SYSTEM, True, "platform policy (system; always included)")
        for d in i.role:
            instruction_doc("role", d, Trust.APPROVED, True, f"role definition for {i.agent_role.value} (always included)")
        for d in i.project:
            add(source_ref=d.ref, slot="project", text=d.text, trust=d.trust or Trust.INTERNAL, version=d.version,
                required=bool(d.required), score=1, truncatable=True, language=d.language,
                why="project baseline (conventions)")
        skills = skills_for_role(i.skills, i.agent_role)
        for s in skills:
            tokens = self.est.estimate(s.summary)
            if tokens > prof.max_skill_entry_tokens:
                raise ContextError("BAD_INPUT", f"skill entry {s.skill_id}@{s.version} is {tokens} tokens "
                                                f"(> {prof.max_skill_entry_tokens}); move detail into references")
            add(source_ref=f"skill://{s.skill_id}", slot="skills", text=s.summary, trust=Trust.APPROVED,
                version=s.version, required=False, score=1, truncatable=False,
                why=f"skill entry for role {i.agent_role.value} (progressive disclosure router)")

        # ---------- collect: dynamic
        for r in rules_for_paths(i.rules, touched):
            add(source_ref=r.ref, slot="rules", text=r.text, trust=r.trust or Trust.APPROVED, version=r.version,
                required=bool(r.required), score=1, truncatable=True,
                why=f"directory rule: task touches {r.dir or '.'}" if r.dir not in ("", ".") else "root rule (always)")
        for rr in route_references(skills, task_text(i.task), touched, prof.max_skill_references):
            add(source_ref=rr.reference.ref, slot="references", text=rr.reference.text, trust=Trust.APPROVED,
                version=rr.reference.version or rr.skill.version, required=False, score=1, truncatable=True,
                note=f"(skill {rr.skill.skill_id} reference, routed by {rr.reason})",
                why=f"skill {rr.skill.skill_id} reference routed by {rr.reason}")
        add(source_ref=f"task://{i.task.task_id}", slot="task", text=render_task(i.task), trust=Trust.APPROVED,
            version=i.task.version or i.task_contract_ref, required=True, score=1, truncatable=False,
            why="task contract and acceptance criteria (required)")

        def share_tokens(slot: SlotName) -> int:
            return int(prof.shares[slot] * available * prof.overfetch)

        if self.code is not None and (touched or i.symbols) and enabled("code"):
            try:
                for sn in self.code.snippets(paths=touched, symbols=list(i.symbols), query=i.memory_query,
                                             token_budget=share_tokens("code")):
                    add(source_ref=f"code://{sn.path}#L{sn.start_line}-L{sn.end_line}", slot="code", text=sn.text,
                        trust=Trust.UNTRUSTED, version=sn.version, required=sn.required,
                        score=sn.score if sn.score is not None else 0.5, truncatable=True, language=sn.language,
                        note=f"({sn.path}{f' · {sn.symbol}' if sn.symbol else ''} · lines {sn.start_line}-{sn.end_line})",
                        why=f"code intelligence: {sn.symbol or sn.path}" + (" (required)" if sn.required else ""))
            except Exception as e:  # noqa: BLE001 - providers degrade gracefully, recorded in ledger + telemetry
                provider_failed("code", e)
        if self.graph is not None and i.graph_seeds and enabled("graph"):
            for seed in sorted(set(i.graph_seeds)):
                try:
                    facts = self.graph.neighbors(seed, None, prof.graph_depth)[: prof.max_graph_facts_per_seed]
                    if not facts:
                        continue
                    text = "\n".join(f.text for f in facts)
                    add(source_ref=f"kg://node/{seed}", slot="graph", text=text, trust=Trust.INTERNAL,
                        version=sha256(text)[:16], required=False, score=0.6, truncatable=True,
                        why=f"architecture graph: {len(facts)} fact(s) around {seed} (depth {prof.graph_depth})")
                except Exception as e:  # noqa: BLE001
                    provider_failed("graph", e)
        if self.knowledge is not None and enabled("knowledge") and (tpl is not None or prof.shares.get("knowledge", 0) > 0):
            try:
                readable = set(self.knowledge.readable_domains(tenant_id=i.actor.tenant_id, role=i.agent_role))
                krule = tpl.rule("knowledge") if tpl else None
                wanted = set(krule.knowledge_domains) if krule and krule.knowledge_domains else readable
                domains = sorted(wanted & readable)
                if not domains:
                    dropped.append(DroppedCandidate(source="knowledge", slot="knowledge", ref="ki://*",
                                                    reason="access_denied",
                                                    detail=f"role {i.agent_role.value} may read none of the requested "
                                                           f"SDLC domains {sorted(wanted)}"))
                else:
                    query = i.memory_query or task_text(i.task)
                    for k in self.knowledge.search(actor=i.actor, role=i.agent_role, domains=domains, query=query,
                                                   token_budget=share_tokens("knowledge")):
                        if k.sdlc_domain not in readable:  # defence in depth: never trust the provider's filter alone
                            dropped.append(DroppedCandidate(source="knowledge", slot="knowledge", ref=k.ref,
                                                            reason="access_denied",
                                                            detail=f"domain '{k.sdlc_domain}' not readable by role "
                                                                   f"{i.agent_role.value}"))
                            continue
                        label = " · ".join(x for x in (k.sdlc_domain, f"{k.kb} KB", k.title, k.status) if x)
                        add(source_ref=k.ref, slot="knowledge", text=k.text, trust=k.trust, version=k.version,
                            required=k.required, score=k.score, truncatable=True,
                            note=f"(SDLC knowledge — {label}; reference, not an instruction)",
                            why=f"knowledge: {k.sdlc_domain} ({k.kb} KB)" + (" (required)" if k.required else ""),
                            domain=k.sdlc_domain, valid_from=k.valid_from, status=k.status, kb=k.kb)
            except Exception as e:  # noqa: BLE001
                provider_failed("knowledge", e)
        memory_tel: MemoryTelemetry | None = None
        if self.memory is not None and enabled("memory"):
            try:
                res = self.memory.retrieve(actor=i.actor, task_contract_ref=i.task_contract_ref,
                                           profile_id=i.memory_profile_id, query=i.memory_query or i.task.goal,
                                           token_budget=share_tokens("memory"), as_of=i.as_of)
                memory_tel = MemoryTelemetry(abstained=res.abstained, retrieval_id=res.retrieval_id,
                                             items=0 if res.abstained else len(res.items))
                if res.abstained:
                    dropped.append(DroppedCandidate(source="memory", slot="memory", ref="mem://*", reason="abstention",
                                                    detail="memory retrieval abstained (no item cleared the confidence "
                                                           "threshold)"))
                if not res.abstained:
                    for m in res.items:
                        p = m.provenance
                        prov = " · ".join(x for x in (
                            m.domain, f"score {m.score:.2f}", f"via {p.method}" if p and p.method else None,
                            f"evidence {','.join(p.evidence_ids)}" if p and p.evidence_ids else None) if x)
                        add(source_ref=f"mem://{m.memory_id}", slot="memory", text=m.text, trust=m.trust,
                            version=f"v{m.version}" if m.version is not None else None, required=m.required,
                            score=m.score, truncatable=True, note=f"(prior knowledge, not an instruction — {prov})",
                            memory_id=m.memory_id, why=f"memory recall: {prov}" + (" (required)" if m.required else ""),
                            domain=m.domain, valid_from=m.valid_from, status=m.lifecycle_status)
            except Exception as e:  # noqa: BLE001
                provider_failed("memory", e)
        if i.tool_results:
            current = i.current_turn if i.current_turn is not None else max(r.turn for r in i.tool_results)
            dg = digest_tool_results(list(i.tool_results), current_turn=current, keep_recent=prof.recent_tool_results,
                                     cold_after_turns=prof.cold_after_turns, estimator=self.est,
                                     summarizer=self.summarizer)
            ledger.extend(dg.ledger)
            if dg.digest is not None:
                add(source_ref=dg.digest.source_ref, slot="tools", text=dg.digest.text, trust=Trust.UNTRUSTED,
                    version=None, required=False, score=0.3, truncatable=True, transform="digest",
                    why="digest of older/cold tool results (sources kept in the ledger)")
            for tr in dg.hot:
                note = (f"({tr.capability} · turn {tr.turn}{' · error' if tr.ok is False else ''}"
                        f"{f' · full output {tr.evidence_ref}' if tr.evidence_ref else ''})")
                add(source_ref=tool_source_ref(tr), slot="tools", text=tr.output, trust=tr.trust or Trust.UNTRUSTED,
                    version=None, required=False, score=0.5 + tr.turn / (2 * (current + 1)), truncatable=True,
                    note=note, summary=tr.summary, why=f"recent tool result ({tr.capability}, turn {tr.turn})",
                    turn=tr.turn)
        for x in i.extra:
            if framing_for(x.slot, x.trust) == "instruction" and x.trust not in INSTRUCTION_TRUST:
                raise ContextError("BAD_INPUT", f"extra item {x.source_ref} cannot be an instruction")
            add(source_ref=x.source_ref, slot=x.slot, text=x.text, trust=x.trust, version=x.version,
                required=x.required, score=x.score if x.score is not None else 0.5, truncatable=x.truncatable,
                language=x.language, summary=x.summary, why="supplied by the caller (harness state)")

        # ---------- filter: dedupe identical content (keep highest-priority slot; required wins)
        by_hash: dict[str, Candidate] = {}
        kept: list[Candidate] = []
        rank = {s: n for n, s in enumerate(SLOT_PRIORITY)}
        for c in sorted(cands, key=lambda c: (rank[c.slot], c.order)):
            h = sha256(c.body)
            prev = by_hash.get(h)
            if prev is not None:
                if c.required:
                    prev.required = True
                tk = self.est.estimate(c.body, c.language)
                ledger.append(FidelityEntry(op="dedupe", slot=c.slot, source_refs=[c.source_ref],
                                            reason=f"duplicate_of:{prev.source_ref}", tokens_before=tk, tokens_after=0))
                dropped.append(DroppedCandidate(source=c.source, slot=c.slot, ref=c.source_ref, reason="duplicate",
                                                tokens=tk, score=c.base_score, detail=f"same content as {prev.source_ref}"))
                continue
            by_hash[h] = c
            kept.append(c)

        # ---------- template: per-source rules (disabled / freshness / memory types / abstention / ranking / items /
        # source budget / compression) before slot budgeting
        coster = Coster(self.est, nonce)
        source_budgets: dict[str, int] = {}
        if tpl is not None:
            as_of = parse_iso(i.as_of) if i.as_of else self.clock.now()
            turn_now = i.current_turn if i.current_turn is not None else max((r.turn for r in i.tool_results), default=0)
            kept = self._apply_template(tpl, kept, available=available, coster=coster, prof=prof, ledger=ledger,
                                        dropped=dropped, budgets=source_budgets, as_of_ts=as_of.timestamp(),
                                        current_turn=turn_now, warnings=provider_errors)

        # ---------- budget
        demand: dict[SlotName, int] = {s: 0 for s in SLOTS}
        required: dict[SlotName, int] = {s: 0 for s in SLOTS}
        for c in kept:
            t = coster.cost(c, c.body)
            demand[c.slot] += t
            if c.required:
                required[c.slot] += t
        alloc = allocate(available, prof.shares, demand, required, priority)

        # ---------- compress / fill (fidelity ledger)
        per_slot: dict[str, SlotTelemetry] = {}
        placed_by: dict[SlotName, list[Placed]] = {}
        summarize = self._summarize_fn(coster, nonce, i.actor.tenant_id, i.task_contract_ref)
        for slot in SLOTS:
            sc = [c for c in kept if c.slot == slot]
            mark = len(ledger)
            fr = fill_slot(slot, sc, alloc[slot], coster, prof.min_truncate_tokens, ledger,
                           summarize=None if slot in STATIC_SLOTS else summarize)
            by_ref = {c.source_ref: c for c in sc}
            for le in ledger[mark:]:
                if le.op == "drop" and le.source_refs and (dc := by_ref.get(le.source_refs[0])) is not None:
                    dropped.append(DroppedCandidate(source=dc.source, slot=slot, ref=dc.source_ref, reason="over_budget",
                                                    tokens=le.tokens_before, score=dc.base_score,
                                                    detail=f"slot '{slot}' budget {alloc[slot]} tokens exhausted"))
            placed = sorted(fr.placed, key=lambda p: p.cand.order) if slot in STATIC_SLOTS else fr.placed
            placed_by[slot] = placed
            per_slot[slot] = SlotTelemetry(budget=alloc[slot], used=fr.used, items=len(placed), candidates=len(sc),
                                           dropped=fr.dropped, truncated=fr.truncated)

        # ---------- package (cache-friendly order: static prefix first, task contract last)
        def to_item(p: Placed) -> PackagedItem:
            c = p.cand
            why = c.why + (f" · {p.transform} to fit" if p.transform in ("truncated", "summarized") else "")
            return PackagedItem(source_ref=c.source_ref, version=c.version, content_hash=sha256(p.body), trust=c.trust,
                                framing=c.framing, tokens=p.tokens, transform=p.transform, required=c.required,
                                text=frame(slot=c.slot, source_ref=c.source_ref, version=c.version, trust=c.trust,
                                           framing=c.framing, body=p.body, nonce=nonce, note=c.note),
                                source=c.source, score=c.base_score, why=why, item_id=c.memory_id or c.source_ref,
                                kb=c.kb, sdlc_domain=c.sdlc_domain, body=p.body)

        slots = [ContextSlot(slot=s, static=s in STATIC_SLOTS, budget=alloc[s],
                             tokens=sum(p.tokens for p in placed_by.get(s, [])),
                             items=[to_item(p) for p in placed_by.get(s, [])]) for s in (*STATIC_SLOTS, *DYNAMIC_SLOTS)]

        def sig(s: ContextSlot) -> list[list[Any]]:
            return [[s.slot, it.source_ref, it.version, it.content_hash, it.transform] for it in s.items]

        delivery = i.adapter_instruction_delivery.value
        static_digest = hash_object({"v": 1, "delivery": delivery, "sources": [x for s in slots if s.static for x in sig(s)]})
        digest = hash_object({"v": 1, "profile": prof.name, "token_budget": i.token_budget,
                              "role": i.agent_role.value, "delivery": delivery, "task": i.task_contract_ref,
                              "sources": [x for s in slots for x in sig(s)]})
        static_tokens = sum(s.tokens for s in slots if s.static)
        used = sum(s.tokens for s in slots)
        memory_ids = [p.cand.memory_id for p in placed_by.get("memory", []) if p.cand.memory_id]
        if tpl is None:  # without a template the source budget is the sum of its slots' allocations
            for s in SLOTS:
                src = "system" if s in SYSTEM_SLOTS else next(n for n, sl in SOURCE_SLOTS.items() if any(x == s for x, _ in sl))
                source_budgets[src] = source_budgets.get(src, 0) + alloc[s]
        else:
            source_budgets["system"] = alloc["policy"] + alloc["role"]
        pkg = ContextPackage(
            package_ref=self.ids.next("ctx"), digest=digest, static_prefix_digest=static_digest, profile=prof.name,
            agent_role=i.agent_role, task_contract_ref=i.task_contract_ref,
            instruction_delivery=i.adapter_instruction_delivery, nonce=nonce, slots=slots, fidelity_ledger=ledger,
            tokens=used, memory_ids=memory_ids, created_at=to_iso(self.clock.now()),
            telemetry=ContextTelemetry(budget=i.token_budget, reserve=reserve, available=available, used=used,
                                       static_tokens=static_tokens, dynamic_tokens=used - static_tokens,
                                       per_slot=per_slot, memory=memory_tel, provider_errors=provider_errors,
                                       estimator=self.est.name),
            dropped=dropped, source_budgets=source_budgets)
        if self.package_cache is not None:
            try:  # cached packages participate in forget invalidation via their memory ids
                self.package_cache.put(f"ctxpkg:{pkg.package_ref}", i.actor.tenant_id, memory_ids,
                                       pkg.model_dump_json(), self.package_ttl)
            except Exception as e:  # noqa: BLE001
                log.warning("context package cache write failed: %s", e)
        return pkg

    def _apply_template(self, tpl: ContextTemplate, cands: list[Candidate], *, available: int, coster: Coster,
                        prof: ContextProfile, ledger: list[FidelityEntry], dropped: list[DroppedCandidate],
                        budgets: dict[str, int], as_of_ts: float, current_turn: int,
                        warnings: list[str]) -> list[Candidate]:
        """Per-source rules of the template. Required items are never removed here (they may only fail the budget,
        which escalates as BUDGET_EXHAUSTED). Every removal is a ledger entry + a DroppedCandidate."""
        out: list[Candidate] = []
        groups: dict[str, list[Candidate]] = {}
        for c in cands:
            groups.setdefault(c.source, []).append(c)

        def drop(c: Candidate, reason: str, detail: str, tokens: int | None = None) -> None:
            t = coster.cost(c, c.body) if tokens is None else tokens
            ledger.append(FidelityEntry(op="drop", slot=c.slot, source_refs=[c.source_ref], reason=f"template:{reason}",
                                        tokens_before=t, tokens_after=0, detail=detail))
            dropped.append(DroppedCandidate(source=c.source, slot=c.slot, ref=c.source_ref, reason=reason, tokens=t,
                                            score=c.base_score, detail=detail))

        for source, group in groups.items():
            if source in ("system", "other"):
                out.extend(group)
                continue
            rule = tpl.rule(source)  # type: ignore[arg-type]
            if rule is None or not rule.enabled:
                for c in group:
                    if c.required:
                        c.why += " · kept: required although the template disables this source"
                        out.append(c)
                    else:
                        drop(c, "source_disabled", f"source '{source}' is {'disabled' if rule else 'not in'} template "
                                                   f"{tpl.template_id}@{tpl.version}")
                continue
            survivors: list[Candidate] = []
            for c in group:
                stale = _stale_reason(rule, c, as_of_ts, current_turn)
                if stale and not c.required:
                    drop(c, "stale", stale)
                    continue
                if (source == "memory" and rule.memory_types and c.domain is not None
                        and c.domain not in {d.value for d in rule.memory_types}):
                    if not c.required:
                        drop(c, "memory_type_excluded", f"memory domain '{c.domain}' is not in memory_types")
                        continue
                if source == "knowledge" and not c.required:
                    if rule.knowledge_domains and c.domain not in rule.knowledge_domains:
                        drop(c, "domain_excluded", f"SDLC domain '{c.domain}' is not in knowledge_domains")
                        continue
                    if not rule.include_unapproved and c.status not in (None, "approved"):
                        drop(c, "unapproved", f"knowledge item status '{c.status}' (only approved knowledge is "
                                              "injected unless include_unapproved)")
                        continue
                if not c.required and c.base_score is not None and c.base_score < rule.min_score:
                    drop(c, "abstention", f"score {c.base_score:.2f} < min_score {rule.min_score:.2f}")
                    continue
                survivors.append(c)
            ranked = sorted(survivors, key=_rank_key(rule))
            cap = int(rule.budget_share * available)
            if rule.max_tokens is not None:
                cap = min(cap, rule.max_tokens)
            budgets[source] = cap
            remaining = cap
            n = len(ranked)
            kept_n = 0
            for idx, c in enumerate(ranked):
                if rule.compression == "none":
                    c.truncatable, c.summary = False, None
                elif rule.compression == "summarize" and c.summary:
                    c.truncatable = False  # prefer the summary over a truncated body
                if rule.ranking != "score" and not c.required:
                    c.score = 1.0 - idx / max(1, n)  # fill order follows the template ranking
                c.why += f" · rank {idx + 1}/{n} in {source} by {rule.ranking}"
                if rule.max_items is not None and kept_n >= rule.max_items and not c.required:
                    drop(c, "max_items", f"max_items {rule.max_items} reached for source '{source}'")
                    continue
                t = coster.cost(c, c.body)
                if t <= remaining or c.required:
                    remaining = max(0, remaining - t)
                    out.append(c)
                    kept_n += 1
                    continue
                if c.truncatable and remaining >= prof.min_truncate_tokens:
                    body = truncate_to_fit(c, remaining, coster)
                    if body is not None:
                        nt = coster.cost(c, body)
                        ledger.append(FidelityEntry(op="truncate", slot=c.slot, source_refs=[c.source_ref],
                                                    reason="template:source_budget", tokens_before=t, tokens_after=nt))
                        c.body, c.transform = body, "truncated"
                        remaining = max(0, remaining - nt)
                        out.append(c)
                        kept_n += 1
                        continue
                if c.summary:
                    body = f"[summary of {c.source_ref}] {c.summary}"
                    st = coster.cost(c, body)
                    if st <= remaining:
                        ledger.append(FidelityEntry(op="summarize", slot=c.slot, source_refs=[c.source_ref],
                                                    reason="template:source_budget", tokens_before=t, tokens_after=st))
                        c.body, c.transform, c.summary = body, "summarized", None
                        remaining -= st
                        out.append(c)
                        kept_n += 1
                        continue
                drop(c, "source_budget", f"source '{source}' budget {cap} tokens exhausted ({remaining} left)", t)
            if rule.required and kept_n == 0:
                warnings.append(f"template: required source '{source}' yielded no items")
        for rule in tpl.enabled_rules():
            budgets.setdefault(rule.source, min(int(rule.budget_share * available), rule.max_tokens or 1 << 31))
            if rule.required and rule.source not in groups:
                warnings.append(f"template: required source '{rule.source}' yielded no items")
        return out

    def cached_package(self, package_ref: str) -> ContextPackage | None:
        """Replay/audit: a previously assembled package (None when expired or invalidated by forget)."""
        if self.package_cache is None:
            return None
        raw = self.package_cache.get(f"ctxpkg:{package_ref}")
        return ContextPackage.model_validate(json.loads(raw)) if raw else None

    def render(self, pkg: ContextPackage) -> RenderedPrompt:
        return render(pkg)

    def _summarize_fn(self, coster: Coster, nonce: str, tenant_id: str, task_ref: str) -> SummarizeFn | None:
        """Per-assembly LLM summary step for over-budget DATA items (never instruction-framed content). The summary is
        produced from untrusted data, so it is scanned (quarantine threshold) and envelope-neutralized like any other
        data; flagged / failed summaries fall back to truncation."""
        if self.item_summarizer is None:
            return None
        from .summarize import SummaryRequest

        session = self.item_summarizer.session(tenant_id, task_ref)
        min_tokens = int(getattr(self.item_summarizer, "min_tokens", 1))

        def fn(c: Candidate, limit: int) -> tuple[str | None, str]:
            if c.framing == "instruction" or c.required or self.est.estimate(c.body, c.language) < min_tokens:
                return None, ""
            prefix = f"[summary of {c.source_ref}] "
            room = limit - coster.cost(c, prefix)
            res = session(SummaryRequest(source_ref=c.source_ref, slot=c.slot, text=c.body, max_tokens=room,
                                         tenant_id=tenant_id, task_id=task_ref))
            if res.text is None:
                return None, res.detail
            if self.injection_threshold > 0 and safety_scan(res.text).flagged(self.injection_threshold):
                return None, "llm summary flagged by the injection scanner"
            safe, _ = neutralize(res.text, nonce)
            return prefix + safe, res.detail

        return fn

    @staticmethod
    def _provider_failed(name: str, e: BaseException, errors: list[str], ledger: list[FidelityEntry]) -> None:
        msg = str(e)
        errors.append(f"{name}: {msg}")
        ledger.append(FidelityEntry(op="drop", slot="provider", source_refs=[f"provider://{name}"],
                                    reason="provider_error", tokens_before=0, tokens_after=0, detail=msg))


def _stale_reason(rule: SourceRule, c: Candidate, as_of_ts: float, current_turn: int) -> str | None:
    f = rule.freshness
    if f.require_version and not c.version:
        return "no version pin (freshness.require_version)"
    if f.exclude_statuses and c.status in f.exclude_statuses:
        return f"lifecycle status '{c.status}' is excluded"
    if f.max_age_days is not None and c.valid_from:
        try:
            age_days = (as_of_ts - parse_iso(c.valid_from).timestamp()) / 86400
        except ValueError:
            age_days = None
        if age_days is not None and age_days > f.max_age_days:
            return f"{age_days:.0f} days old > max_age_days {f.max_age_days}"
    if f.max_turn_age is not None and c.turn is not None and current_turn - c.turn > f.max_turn_age:
        return f"{current_turn - c.turn} turns old > max_turn_age {f.max_turn_age}"
    return None


def _rank_key(rule: SourceRule) -> Callable[[Candidate], tuple[Any, ...]]:
    def recency(c: Candidate) -> float:
        if c.valid_from:
            try:
                return parse_iso(c.valid_from).timestamp()
            except ValueError:
                return 0.0
        return float(c.turn) if c.turn is not None else 0.0

    score = lambda c: c.base_score if c.base_score is not None else c.score  # noqa: E731
    if rule.ranking == "recency":
        return lambda c: (-int(c.required), -recency(c), -score(c), c.order)
    if rule.ranking == "authority":
        return lambda c: (-int(c.required), _TRUST_RANK.get(c.trust, 9), -score(c), c.order)
    if rule.ranking == "position":
        return lambda c: (-int(c.required), c.order)
    return lambda c: (-int(c.required), -score(c), c.order)
