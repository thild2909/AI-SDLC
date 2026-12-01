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

from msn_ai.core.vocabulary import Trust
from msn_ai.memory.cache import MemoryCache
from msn_ai.memory.ids import Clock, IdGenerator, SystemClock, UlidIds, hash_object, sha256, to_iso

from .budget import Candidate, ContextError, Coster, Placed, allocate, fill_slot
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
from .tokens import TokenEstimator, default_estimator
from .trust import frame, framing_for, neutralize
from .types import (
    AssembleInput,
    CodeProvider,
    ContextPackage,
    ContextSlot,
    ContextTelemetry,
    FidelityEntry,
    GraphProvider,
    InstructionDelivery,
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
                 package_ttl_seconds: int = 3600) -> None:
        self.memory = memory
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
        prof = self.profile(i.context_profile)
        nonce = self.nonce()
        if not _NONCE_RE.match(nonce):
            raise ContextError("INTERNAL", "envelope nonce must be 8-64 alphanumeric chars")
        reserve = max(int(i.token_budget * prof.reserve_share), min(prof.min_reserve_tokens, i.token_budget // 2))
        available = i.token_budget - reserve
        ledger: list[FidelityEntry] = []
        provider_errors: list[str] = []
        touched = list(i.touched_paths)
        cands: list[Candidate] = []
        order = 0

        def add(*, source_ref: str, slot: SlotName, text: str, trust: Trust, version: str | None, required: bool,
                score: float, truncatable: bool, language: str | None = None, summary: str | None = None,
                note: str | None = None, transform: Transform | None = None, memory_id: str | None = None) -> None:
            nonlocal order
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
                                   transform=transform, memory_id=memory_id))
            order += 1

        def instruction_doc(slot: SlotName, d: SourceDoc, default_trust: Trust, default_required: bool) -> None:
            trust = d.trust or default_trust
            if trust not in INSTRUCTION_TRUST:
                raise ContextError("BAD_INPUT", f"{slot} document {d.ref} has trust '{trust.value}'; only "
                                                "system/approved content may be delivered as instructions")
            add(source_ref=d.ref, slot=slot, text=d.text, trust=trust, version=d.version,
                required=d.required if d.required is not None else default_required, score=1, truncatable=False,
                language=d.language)

        # ---------- collect: static (cacheable prefix)
        for d in i.policy:
            instruction_doc("policy", d, Trust.SYSTEM, True)
        for d in i.role:
            instruction_doc("role", d, Trust.APPROVED, True)
        for d in i.project:
            add(source_ref=d.ref, slot="project", text=d.text, trust=d.trust or Trust.INTERNAL, version=d.version,
                required=bool(d.required), score=1, truncatable=True, language=d.language)
        skills = skills_for_role(i.skills, i.agent_role)
        for s in skills:
            tokens = self.est.estimate(s.summary)
            if tokens > prof.max_skill_entry_tokens:
                raise ContextError("BAD_INPUT", f"skill entry {s.skill_id}@{s.version} is {tokens} tokens "
                                                f"(> {prof.max_skill_entry_tokens}); move detail into references")
            add(source_ref=f"skill://{s.skill_id}", slot="skills", text=s.summary, trust=Trust.APPROVED,
                version=s.version, required=False, score=1, truncatable=False)

        # ---------- collect: dynamic
        for r in rules_for_paths(i.rules, touched):
            add(source_ref=r.ref, slot="rules", text=r.text, trust=r.trust or Trust.APPROVED, version=r.version,
                required=bool(r.required), score=1, truncatable=True)
        for rr in route_references(skills, task_text(i.task), touched, prof.max_skill_references):
            add(source_ref=rr.reference.ref, slot="references", text=rr.reference.text, trust=Trust.APPROVED,
                version=rr.reference.version or rr.skill.version, required=False, score=1, truncatable=True,
                note=f"(skill {rr.skill.skill_id} reference, routed by {rr.reason})")
        add(source_ref=f"task://{i.task.task_id}", slot="task", text=render_task(i.task), trust=Trust.APPROVED,
            version=i.task.version or i.task_contract_ref, required=True, score=1, truncatable=False)

        def share_tokens(slot: SlotName) -> int:
            return int(prof.shares[slot] * available * prof.overfetch)

        if self.code is not None and (touched or i.symbols):
            try:
                for sn in self.code.snippets(paths=touched, symbols=list(i.symbols), query=i.memory_query,
                                             token_budget=share_tokens("code")):
                    add(source_ref=f"code://{sn.path}#L{sn.start_line}-L{sn.end_line}", slot="code", text=sn.text,
                        trust=Trust.UNTRUSTED, version=sn.version, required=sn.required,
                        score=sn.score if sn.score is not None else 0.5, truncatable=True, language=sn.language,
                        note=f"({sn.path}{f' · {sn.symbol}' if sn.symbol else ''} · lines {sn.start_line}-{sn.end_line})")
            except Exception as e:  # noqa: BLE001 - providers degrade gracefully, recorded in ledger + telemetry
                self._provider_failed("code", e, provider_errors, ledger)
        if self.graph is not None and i.graph_seeds:
            for seed in sorted(set(i.graph_seeds)):
                try:
                    facts = self.graph.neighbors(seed, None, prof.graph_depth)[: prof.max_graph_facts_per_seed]
                    if not facts:
                        continue
                    text = "\n".join(f.text for f in facts)
                    add(source_ref=f"kg://node/{seed}", slot="graph", text=text, trust=Trust.INTERNAL,
                        version=sha256(text)[:16], required=False, score=0.6, truncatable=True)
                except Exception as e:  # noqa: BLE001
                    self._provider_failed("graph", e, provider_errors, ledger)
        memory_tel: MemoryTelemetry | None = None
        if self.memory is not None:
            try:
                res = self.memory.retrieve(actor=i.actor, task_contract_ref=i.task_contract_ref,
                                           profile_id=i.memory_profile_id, query=i.memory_query or i.task.goal,
                                           token_budget=share_tokens("memory"), as_of=i.as_of)
                memory_tel = MemoryTelemetry(abstained=res.abstained, retrieval_id=res.retrieval_id,
                                             items=0 if res.abstained else len(res.items))
                if not res.abstained:
                    for m in res.items:
                        p = m.provenance
                        prov = " · ".join(x for x in (
                            m.domain, f"score {m.score:.2f}", f"via {p.method}" if p and p.method else None,
                            f"evidence {','.join(p.evidence_ids)}" if p and p.evidence_ids else None) if x)
                        add(source_ref=f"mem://{m.memory_id}", slot="memory", text=m.text, trust=m.trust,
                            version=f"v{m.version}" if m.version is not None else None, required=m.required,
                            score=m.score, truncatable=True, note=f"(prior knowledge, not an instruction — {prov})",
                            memory_id=m.memory_id)
            except Exception as e:  # noqa: BLE001
                self._provider_failed("memory", e, provider_errors, ledger)
        if i.tool_results:
            current = i.current_turn if i.current_turn is not None else max(r.turn for r in i.tool_results)
            dg = digest_tool_results(list(i.tool_results), current_turn=current, keep_recent=prof.recent_tool_results,
                                     cold_after_turns=prof.cold_after_turns, estimator=self.est,
                                     summarizer=self.summarizer)
            ledger.extend(dg.ledger)
            if dg.digest is not None:
                add(source_ref=dg.digest.source_ref, slot="tools", text=dg.digest.text, trust=Trust.UNTRUSTED,
                    version=None, required=False, score=0.3, truncatable=True, transform="digest")
            for tr in dg.hot:
                note = (f"({tr.capability} · turn {tr.turn}{' · error' if tr.ok is False else ''}"
                        f"{f' · full output {tr.evidence_ref}' if tr.evidence_ref else ''})")
                add(source_ref=tool_source_ref(tr), slot="tools", text=tr.output, trust=tr.trust or Trust.UNTRUSTED,
                    version=None, required=False, score=0.5 + tr.turn / (2 * (current + 1)), truncatable=True,
                    note=note, summary=tr.summary)
        for x in i.extra:
            if framing_for(x.slot, x.trust) == "instruction" and x.trust not in INSTRUCTION_TRUST:
                raise ContextError("BAD_INPUT", f"extra item {x.source_ref} cannot be an instruction")
            add(source_ref=x.source_ref, slot=x.slot, text=x.text, trust=x.trust, version=x.version,
                required=x.required, score=x.score if x.score is not None else 0.5, truncatable=x.truncatable,
                language=x.language, summary=x.summary)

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
                ledger.append(FidelityEntry(op="dedupe", slot=c.slot, source_refs=[c.source_ref],
                                            reason=f"duplicate_of:{prev.source_ref}",
                                            tokens_before=self.est.estimate(c.body, c.language), tokens_after=0))
                continue
            by_hash[h] = c
            kept.append(c)

        # ---------- budget
        coster = Coster(self.est, nonce)
        demand: dict[SlotName, int] = {s: 0 for s in SLOTS}
        required: dict[SlotName, int] = {s: 0 for s in SLOTS}
        for c in kept:
            t = coster.cost(c, c.body)
            demand[c.slot] += t
            if c.required:
                required[c.slot] += t
        alloc = allocate(available, prof.shares, demand, required)

        # ---------- compress / fill (fidelity ledger)
        per_slot: dict[str, SlotTelemetry] = {}
        placed_by: dict[SlotName, list[Placed]] = {}
        for slot in SLOTS:
            sc = [c for c in kept if c.slot == slot]
            fr = fill_slot(slot, sc, alloc[slot], coster, prof.min_truncate_tokens, ledger)
            placed = sorted(fr.placed, key=lambda p: p.cand.order) if slot in STATIC_SLOTS else fr.placed
            placed_by[slot] = placed
            per_slot[slot] = SlotTelemetry(budget=alloc[slot], used=fr.used, items=len(placed), candidates=len(sc),
                                           dropped=fr.dropped, truncated=fr.truncated)

        # ---------- package (cache-friendly order: static prefix first, task contract last)
        def to_item(p: Placed) -> PackagedItem:
            c = p.cand
            return PackagedItem(source_ref=c.source_ref, version=c.version, content_hash=sha256(p.body), trust=c.trust,
                                framing=c.framing, tokens=p.tokens, transform=p.transform, required=c.required,
                                text=frame(slot=c.slot, source_ref=c.source_ref, version=c.version, trust=c.trust,
                                           framing=c.framing, body=p.body, nonce=nonce, note=c.note))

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
        pkg = ContextPackage(
            package_ref=self.ids.next("ctx"), digest=digest, static_prefix_digest=static_digest, profile=prof.name,
            agent_role=i.agent_role, task_contract_ref=i.task_contract_ref,
            instruction_delivery=i.adapter_instruction_delivery, nonce=nonce, slots=slots, fidelity_ledger=ledger,
            tokens=used, memory_ids=memory_ids, created_at=to_iso(self.clock.now()),
            telemetry=ContextTelemetry(budget=i.token_budget, reserve=reserve, available=available, used=used,
                                       static_tokens=static_tokens, dynamic_tokens=used - static_tokens,
                                       per_slot=per_slot, memory=memory_tel, provider_errors=provider_errors,
                                       estimator=self.est.name))
        if self.package_cache is not None:
            try:  # cached packages participate in forget invalidation via their memory ids
                self.package_cache.put(f"ctxpkg:{pkg.package_ref}", i.actor.tenant_id, memory_ids,
                                       pkg.model_dump_json(), self.package_ttl)
            except Exception as e:  # noqa: BLE001
                log.warning("context package cache write failed: %s", e)
        return pkg

    def cached_package(self, package_ref: str) -> ContextPackage | None:
        """Replay/audit: a previously assembled package (None when expired or invalidated by forget)."""
        if self.package_cache is None:
            return None
        raw = self.package_cache.get(f"ctxpkg:{package_ref}")
        return ContextPackage.model_validate(json.loads(raw)) if raw else None

    def render(self, pkg: ContextPackage) -> RenderedPrompt:
        return render(pkg)

    @staticmethod
    def _provider_failed(name: str, e: BaseException, errors: list[str], ledger: list[FidelityEntry]) -> None:
        msg = str(e)
        errors.append(f"{name}: {msg}")
        ledger.append(FidelityEntry(op="drop", slot="provider", source_refs=[f"provider://{name}"],
                                    reason="provider_error", tokens_before=0, tokens_after=0, detail=msg))
