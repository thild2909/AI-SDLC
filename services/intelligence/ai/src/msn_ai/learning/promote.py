"""Project → organization (tenant) scope promotion of a learning (or any validated) memory.

Rules (enforced here, called through `MemoryManager.promote_scope`):
- only `tenant` is a valid target — `global_msn` is never written from tenant data (cross-tenant learning is forbidden);
- only a human principal may promote (same rule as approval: agents never widen the reach of memory);
- only `validated` / `approved` memories, never instruction-like ones, and only with active evidence;
- a NEW memory is created at tenant scope (project_id NULL) — the project memory stays untouched — starting as
  `validated` with the same evidence (+ a `memory:<src>@v<n>` promotion evidence row); approval at tenant scope is a
  separate human step. Provenance method = `promote_scope:<src>@v<n>`; a `derived_from` link points at the source;
  the audit log records who promoted what and why;
- leakage check: the text/content must not carry project-specific identifiers (the project id, repository / file
  paths, hostnames / URLs / IPs, e-mails, ticket keys). If it does, the promotion is refused unless the human supplies
  a `redacted_text` (content string leaves are then sanitised automatically unless `redacted_content` is given); the
  final text + content are checked again.
"""
from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from msn_ai.core.vocabulary import Trust
from msn_ai.memory.errors import MemoryError
from msn_ai.memory.governance.admission import admit_content, instruction_flags, is_agent_actor
from msn_ai.memory.ids import add_days, hash_object
from msn_ai.memory.lifecycle import INJECTABLE_STATUSES, retention_for
from msn_ai.memory.store.types import AddEvidence, AddLink, ChangeInfo, InsertVersion, LinkRow, MemoryRow
from msn_ai.memory.types import (
    EvidenceRefInput,
    InjectionMode,
    LifecycleStatus,
    MemoryActor,
    MemoryRelation,
    MemoryScope,
    MemoryUnit,
    Provenance,
)

if TYPE_CHECKING:
    from msn_ai.memory.manager import MemoryManager

PROMOTED_FLAG = "promoted_scope"
#: content keys that hold internal references (memory / evidence / task ids), not prose: not leakage-scanned.
REFERENCE_KEYS = frozenset({"learning_id", "evidence_ids", "source_memory_ids", "episodes", "task_ids",
                            "promoted_from", "signature", "learning_kind", "failure_type", "scope", "sdlc_domain",
                            "applicable_roles", "counts"})
#: generic `ABC-123` shaped tokens that are standards, not ticket keys.
_GENERIC_KEY_PREFIXES = frozenset({"LEARN", "UTF", "ISO", "SHA", "RFC", "CVE", "CWE", "HTTP", "TLS", "ES", "IEEE",
                                   "OWASP", "AES", "RSA", "MD", "GPT", "WCAG", "PCI", "SOC", "NIST", "X"})
_TLDS = ("com|net|org|io|dev|app|ai|co|vn|cloud|internal|local|corp|lan|intra|svc|cluster|gov|edu|uk|de|jp|fr|sg|au"
         "|us")

_URL = re.compile(r"\b[a-z][a-z0-9+.-]*://[^\s<>\"')]+", re.IGNORECASE)
_EMAIL = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_IP = re.compile(r"(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])")
_HOST = re.compile(rf"\b(?:[a-z0-9](?:[a-z0-9-]{{0,61}}[a-z0-9])?\.)+(?:{_TLDS})\b(?::\d{{2,5}})?", re.IGNORECASE)
_TICKET = re.compile(r"\b([A-Z][A-Z0-9]{1,9})-\d{1,7}\b")
_PATH = re.compile(r"(?<![\w:/.-])(?:[A-Za-z]:[\\/]|~?/|\.{1,2}/)?(?:[\w@*.-]+[\\/])+[\w@*.-]*[\w*]")
_EXT = re.compile(r"\.[A-Za-z0-9]{1,8}$")


@dataclass(frozen=True)
class LeakFinding:
    type: str  # project_id | path | url | host | ip | email | ticket | identifier
    value: str
    where: str  # $text | $content.<path>


class LeakageError(MemoryError):
    """Promotion refused: project-specific identifiers would leak into organization-wide memory."""

    def __init__(self, findings: Sequence[LeakFinding], message: str) -> None:
        kinds = ", ".join(sorted({f.type for f in findings}))
        super().__init__("FORBIDDEN", message, hint=f"project-specific identifiers found ({kinds}); provide "
                                                    "redacted_text (and optionally redacted_content)")
        self.findings = list(findings)


def _looks_like_path(s: str) -> bool:
    seps = len(re.findall(r"[\\/]", s))
    return bool(_EXT.search(s)) or seps >= 2 or s.startswith(("/", "./", "../", "~/")) or "*" in s \
        or bool(re.match(r"^[A-Za-z]:[\\/]", s))


def detect_leaks_in_text(text: str, *, project_id: str | None = None, identifiers: Iterable[str] = (),
                         where: str = "$text") -> list[LeakFinding]:
    """Project-specific identifiers in one string."""
    out: list[LeakFinding] = []
    if not text:
        return out
    rest = text
    for rx, typ in ((_URL, "url"), (_EMAIL, "email")):
        for m in rx.finditer(rest):
            out.append(LeakFinding(typ, m.group(0), where))
        rest = rx.sub(" ", rest)
    for m in _IP.finditer(rest):
        if all(0 <= int(x) <= 255 for x in m.group(0).split(".")):
            out.append(LeakFinding("ip", m.group(0), where))
    for m in _PATH.finditer(rest):
        if _looks_like_path(m.group(0)):
            out.append(LeakFinding("path", m.group(0), where))
    no_paths = _PATH.sub(lambda m: " " if _looks_like_path(m.group(0)) else m.group(0), rest)
    for m in _HOST.finditer(no_paths):
        out.append(LeakFinding("host", m.group(0), where))
    for m in _TICKET.finditer(rest):
        if m.group(1) not in _GENERIC_KEY_PREFIXES:
            out.append(LeakFinding("ticket", m.group(0), where))
    ids = [(project_id, "project_id")] if project_id else []
    ids += [(i, "identifier") for i in identifiers if i and len(i) >= 3]
    for ident, typ in ids:
        if re.search(rf"(?<![A-Za-z0-9]){re.escape(ident)}(?![A-Za-z0-9])", text, re.IGNORECASE):
            out.append(LeakFinding(typ, ident, where))
    return list(dict.fromkeys(out))


def detect_leaks(text: str, content: Any, *, project_id: str | None = None,
                 identifiers: Iterable[str] = ()) -> list[LeakFinding]:
    """Leakage findings over the text and every prose string leaf of the content (reference keys skipped).
    `applicable_paths` entries are project paths by definition."""
    idents = list(identifiers)
    out = detect_leaks_in_text(text, project_id=project_id, identifiers=idents)

    def walk(v: Any, p: str, key: str | None) -> None:
        if key in REFERENCE_KEYS:
            return
        if key == "applicable_paths" and isinstance(v, list):
            out.extend(LeakFinding("path", str(x), f"{p}[{n}]") for n, x in enumerate(v) if str(x).strip())
            return
        if isinstance(v, str):
            out.extend(detect_leaks_in_text(v, project_id=project_id, identifiers=idents, where=p))
        elif isinstance(v, list | tuple):
            for n, x in enumerate(v):
                walk(x, f"{p}[{n}]", None)
        elif isinstance(v, dict):
            for k, x in v.items():
                walk(x, f"{p}.{k}", str(k))

    walk(content, "$content", None)
    return list(dict.fromkeys(out))


def redact_leaks(text: str, findings: Iterable[LeakFinding]) -> str:
    out = text
    for f in sorted({(f.value, f.type) for f in findings}, key=lambda x: -len(x[0])):
        out = re.sub(re.escape(f[0]), f"[project-specific {f[1]}]", out, flags=re.IGNORECASE)
    return out


def sanitize_content(content: Any, *, project_id: str | None, identifiers: Iterable[str] = ()) -> Any:
    """Content with project identifiers redacted in prose leaves; `applicable_paths` dropped (project paths)."""
    idents = list(identifiers)

    def walk(v: Any, key: str | None) -> Any:
        if key in REFERENCE_KEYS:
            return v
        if isinstance(v, str):
            f = detect_leaks_in_text(v, project_id=project_id, identifiers=idents)
            return redact_leaks(v, f) if f else v
        if isinstance(v, list | tuple):
            return [walk(x, None) for x in v]
        if isinstance(v, dict):
            return {k: ([] if k == "applicable_paths" else walk(x, str(k))) for k, x in v.items()}
        return v

    return walk(content, None)


def _identifiers(src: MemoryRow) -> list[str]:
    """Extra project identifiers: the authoritative source ref (repo file) of the source memory."""
    out: list[str] = []
    if src.authoritative_source is not None:
        out.append(src.authoritative_source.ref)
    return out


def promote_scope(m: MemoryManager, actor: MemoryActor, memory_id: str, to_scope: MemoryScope | str = "tenant",
                  reason: str = "", evidence_refs: Sequence[str | EvidenceRefInput] = (), *,
                  redacted_text: str | None = None, redacted_content: Any = None) -> MemoryUnit:
    from msn_ai.memory.manager import check_learning_content, normalize_evidence

    target = MemoryScope(to_scope)
    if target == MemoryScope.GLOBAL_MSN:
        raise MemoryError("FORBIDDEN", "global_msn memory is never created from tenant data (no cross-tenant learning)")
    if target != MemoryScope.TENANT:
        raise MemoryError("INVALID_INPUT", f"promote_scope only promotes project → tenant (got '{target.value}')")
    if not reason.strip():
        raise MemoryError("INVALID_INPUT", "reason is required for scope promotion")
    if is_agent_actor(actor):
        raise MemoryError("APPROVAL_REQUIRES_HUMAN", "Agents cannot promote memory to organization scope; a human "
                                                     "principal must do it")
    src = m.must_get(actor, memory_id)
    if src.project_id is None or src.scope in (MemoryScope.TENANT, MemoryScope.GLOBAL_MSN):
        raise MemoryError("INVALID_INPUT", f"Memory {memory_id} is not project-scoped (scope {src.scope.value})")
    if src.lifecycle_status not in INJECTABLE_STATUSES:
        raise MemoryError("ILLEGAL_TRANSITION", f"Only validated/approved memory can be promoted to organization scope "
                                                f"(is {src.lifecycle_status.value})")
    if "instruction_like" in src.flags:
        raise MemoryError("INSTRUCTION_LIKE_PROMOTION", f"Memory {memory_id} contains instruction-like text and can "
                                                        "never be promoted")
    idem = f"promote_scope:{src.memory_id}@{src.version}:{target.value}"
    existing = m.store.find_by_idempotency_key(actor.tenant_id, idem)
    if existing is not None:
        return m.view(existing)
    active = [e for e in m.store.list_evidence(actor.tenant_id, memory_id) if not e.withdrawn_at]
    if not active:
        raise MemoryError("EVIDENCE_REQUIRED", f"Memory {memory_id} has no active evidence; cannot promote")

    # ---- leakage check
    idents = _identifiers(src)
    leaks = detect_leaks(src.text, src.content, project_id=src.project_id, identifiers=idents)
    text_out, content_out = src.text, src.content
    if leaks and redacted_text is None:
        raise LeakageError(leaks, f"Memory {memory_id} contains project-specific identifiers "
                                  f"({', '.join(sorted({f.type for f in leaks}))}); promotion to organization scope "
                                  "requires a human-redacted text")
    if redacted_text is not None:
        if not redacted_text.strip():
            raise MemoryError("INVALID_INPUT", "redacted_text must not be empty")
        text_out = redacted_text
    if redacted_content is not None:
        content_out = redacted_content
    elif leaks:
        content_out = sanitize_content(src.content, project_id=src.project_id, identifiers=idents)
    if isinstance(content_out, dict) and "learning_kind" in content_out:
        content_out = {**content_out, "scope": "tenant", "promoted_from": f"{src.memory_id}@v{src.version}"}
        check_learning_content(src.domain, content_out)
    remaining = detect_leaks(text_out, content_out, project_id=src.project_id, identifiers=idents)
    if remaining:
        raise LeakageError(remaining, "The redacted text/content still contains project-specific identifiers")

    # ---- admission (secret/PII scan) + poisoning defence on the promoted text
    admitted = admit_content(text_out, content_out, src.classification, src.sensitivity, policy=m.admission,
                             scanner=m.scanner)
    if instruction_flags(admitted.text, admitted.content):
        raise MemoryError("INSTRUCTION_LIKE_PROMOTION", "The promoted text is instruction-like and cannot be promoted")

    now = m.now()
    new_id = m.ids.next("mem")
    rule, retention_name = retention_for(src.form, src.domain, m.retention)
    trust = src.trust_level if src.trust_level in (Trust.SYSTEM, Trust.UNTRUSTED) else Trust.INTERNAL
    flags = [*admitted.flags, *(f for f in src.flags if f in ("llm_proposed",)), PROMOTED_FLAG]
    pinned = "injection_pinned" in src.flags
    evidence = normalize_evidence([
        *(EvidenceRefInput(evidence_id=e.evidence_id, source_kind=e.source_kind) for e in active),
        *evidence_refs,
        EvidenceRefInput(evidence_id=f"memory:{src.memory_id}@v{src.version}", source_kind="memory_promotion"),
    ])
    content_hash = hash_object({"content": admitted.content, "cue": src.cue, "action": src.action,
                                "kind": src.kind.value if src.kind else None})
    row = MemoryRow(
        memory_id=new_id, version=1, tenant_id=actor.tenant_id, project_id=None, scope=MemoryScope.TENANT,
        form=src.form, domain=src.domain, subject=src.subject, cue=src.cue, action=src.action, kind=src.kind,
        content=admitted.content, text=admitted.text, authoritative_source=None,
        provenance=Provenance(created_by=actor.principal, agent_run_id=None, task_id=src.provenance.task_id,
                              method=f"promote_scope:{src.memory_id}@v{src.version}"),
        trust_level=trust, confidence=src.confidence, lifecycle_status=LifecycleStatus.VALIDATED,
        injection_mode=src.injection_mode if pinned else InjectionMode.INJECT, classification=src.classification,
        access_roles=list(src.access_roles), valid_from=now, valid_until=src.valid_until,
        retention_policy=retention_name, created_at=now, updated_at=now, support_count=len(evidence),
        sensitivity=admitted.sensitivity, flags=list(dict.fromkeys(flags)), content_hash=content_hash,
        idempotency_key=idem, request_hash=hash_object({"src": src.memory_id, "v": src.version, "text": admitted.text,
                                                       "content": admitted.content}),
        indexed=True, embedding=m._embed_row(src.subject, admitted.text, src.cue, src.action),
        revalidate_at=None, change=ChangeInfo(by=actor.principal, reason=f"promote_scope from {src.memory_id}: {reason}",
                                              kind="write"),
    )
    if rule.ttl_days is not None and row.valid_until is None:
        row = row.model_copy(update={"valid_until": add_days(now, rule.ttl_days)})
    m.store.apply(actor.tenant_id, [
        InsertVersion(row=row, expected_prev_version=None),
        AddEvidence(rows=m._evidence_rows(actor, new_id, evidence, now)),
        AddLink(link=LinkRow(tenant_id=actor.tenant_id, from_id=new_id, to_id=src.memory_id,
                             relation=MemoryRelation.DERIVED_FROM, created_at=now)),
        m.audit_op(actor, "promote_scope", [new_id, src.memory_id], reason, {
            "from_scope": src.scope.value, "to_scope": target.value, "source_project": src.project_id,
            "source_version": src.version, "redacted": redacted_text is not None or redacted_content is not None,
            "leak_findings": [f"{f.type}@{f.where}" for f in leaks]}),
    ])
    m._emit("memory.candidate_created", actor.tenant_id, new_id, now, {
        "status": LifecycleStatus.VALIDATED.value, "domain": src.domain.value, "form": src.form.value,
        "promoted_from": src.memory_id, "scope": target.value})
    return m.view(m._must_current(actor.tenant_id, new_id))


__all__ = [
    "PROMOTED_FLAG",
    "LeakFinding",
    "LeakageError",
    "detect_leaks",
    "detect_leaks_in_text",
    "promote_scope",
    "redact_leaks",
    "sanitize_content",
]
