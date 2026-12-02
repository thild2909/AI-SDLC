"""Context manifests (context inspection): for every build or preview, WHAT was injected and WHAT was dropped, and why.

A manifest stores references and REDACTED previews only — never the raw context: item text may contain repository
code, tool output or memory that is sensitive. Each included item carries its source, id, score, tokens, transform,
trust/framing, content hash (to verify against a replay) and a short reason; each dropped item carries its reason
(over budget, source budget, abstention, stale, duplicate, disabled source, memory type, provider error…).
Persisted to `ctx.manifests` (append-only, RLS) and read back by the platform BFF / console.
"""
from __future__ import annotations

import json
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field

from msn_ai.memory.governance.scanners import redact, scan_text
from msn_ai.memory.ids import to_iso

from .templates import ContextTemplate, ResolvedTemplate, TemplateSource
from .types import ContextPackage

PREVIEW_CHARS = 240
ManifestKind = Literal["build", "preview"]


class _M(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ManifestItem(_M):
    source: str
    slot: str
    ref: str
    item_id: str
    version: str | None = None
    score: float | None = None
    tokens: int
    transform: str | None = None
    required: bool
    trust: str
    framing: str
    content_hash: str
    why: str
    #: first PREVIEW_CHARS chars of the (possibly transformed) body, secrets/PII replaced by [REDACTED:<type>]
    preview: str
    redactions: int = 0
    #: which knowledge base / SDLC domain fed this item (docs/modules/knowledge.md)
    kb: str | None = None
    sdlc_domain: str | None = None


class DroppedItem(_M):
    source: str
    slot: str
    ref: str
    reason: str
    tokens: int = 0
    score: float | None = None
    detail: str | None = None


class SourceSummary(_M):
    source: str
    enabled: bool
    priority: int | None = None
    budget: int
    used: int
    items: int
    dropped: int
    required: bool = False


class ContextManifest(_M):
    manifest_id: str
    tenant_id: str
    project_id: str | None = None
    task_id: str
    run_id: str | None = None
    kind: ManifestKind
    package_ref: str
    digest: str
    agent_role: str
    task_type: str
    template_id: str
    template_version: int
    template_source: TemplateSource
    profile: str
    token_budget: int
    tokens_used: int
    reserve: int
    memory_abstained: bool | None = None
    sources: list[SourceSummary]
    items: list[ManifestItem]
    dropped: list[DroppedItem]
    ledger: list[dict[str, Any]]
    provider_errors: list[str] = Field(default_factory=list)
    created_by: str
    created_at: str


def redacted_preview(text: str, limit: int = PREVIEW_CHARS) -> tuple[str, int]:
    """Redact secrets/PII over the WHOLE text first (a secret must not be cut in half and leak), then shorten."""
    findings = scan_text(text)
    red = redact(text, findings) if findings else text
    flat = " ".join(red.split())
    return (flat if len(flat) <= limit else flat[: limit - 1] + "…"), len(findings)


def build_manifest(pkg: ContextPackage, *, manifest_id: str, tenant_id: str, project_id: str | None, task_id: str,
                   run_id: str | None, kind: ManifestKind, task_type: str, resolved: ResolvedTemplate | None,
                   created_by: str) -> ContextManifest:
    """Manifest from a package assembled by ContextEngine (items carry source/score/why; drops are in pkg.dropped)."""
    t: ContextTemplate | None = resolved.template if resolved else None
    items: list[ManifestItem] = []
    for s in pkg.slots:
        for it in s.items:
            preview, n = redacted_preview(it.body if it.body is not None else it.text)
            items.append(ManifestItem(
                source=it.source or "other", slot=s.slot, ref=it.source_ref, item_id=it.item_id or it.source_ref,
                version=it.version, score=it.score, tokens=it.tokens, transform=it.transform, required=it.required,
                trust=it.trust.value, framing=it.framing, content_hash=it.content_hash, why=it.why or "", preview=preview,
                redactions=n, kb=it.kb, sdlc_domain=it.sdlc_domain))
    dropped = [DroppedItem(**d.model_dump()) for d in pkg.dropped]
    per_source: dict[str, SourceSummary] = {}
    budgets = pkg.source_budgets
    rules = {r.source: r for r in t.sources} if t else {}
    names = ["system", *(r.source for r in (t.enabled_rules() if t else [])),
             *(r.source for r in (t.sources if t else []) if not r.enabled)]
    for it in items:
        if it.source not in names:
            names.append(it.source)
    for d in dropped:
        if d.source not in names and d.source != "provider":
            names.append(d.source)
    for name in names:
        r = rules.get(name)  # type: ignore[call-overload]
        mine = [i for i in items if i.source == name]
        per_source[name] = SourceSummary(
            source=name, enabled=r.enabled if r else True, priority=r.priority if r else None,
            budget=budgets.get(name, 0), used=sum(i.tokens for i in mine), items=len(mine),
            dropped=sum(1 for d in dropped if d.source == name), required=bool(r.required) if r else name == "system")
    return ContextManifest(
        manifest_id=manifest_id, tenant_id=tenant_id, project_id=project_id, task_id=task_id, run_id=run_id, kind=kind,
        package_ref=pkg.package_ref, digest=pkg.digest, agent_role=pkg.agent_role.value, task_type=task_type,
        template_id=t.template_id if t else f"{pkg.agent_role.value}.{task_type}",
        template_version=t.version if t else 0, template_source=resolved.source if resolved else "none",
        profile=pkg.profile, token_budget=pkg.telemetry.budget, tokens_used=pkg.tokens, reserve=pkg.telemetry.reserve,
        memory_abstained=pkg.telemetry.memory.abstained if pkg.telemetry.memory else None,
        sources=list(per_source.values()), items=items, dropped=dropped,
        ledger=[e.model_dump(mode="json", exclude_none=True) for e in pkg.fidelity_ledger],
        provider_errors=list(pkg.telemetry.provider_errors), created_by=created_by, created_at=pkg.created_at)


# ---------------------------------------------------------------- persistence
class ManifestStore(Protocol):
    def save(self, m: ContextManifest) -> None: ...
    def get(self, tenant_id: str, manifest_id: str) -> ContextManifest | None: ...
    def for_task(self, tenant_id: str, task_id: str, limit: int = 20) -> list[ContextManifest]: ...


class InMemoryManifestStore:
    def __init__(self) -> None:
        self.rows: list[ContextManifest] = []

    def save(self, m: ContextManifest) -> None:
        self.rows.append(m.model_copy(deep=True))

    def get(self, tenant_id: str, manifest_id: str) -> ContextManifest | None:
        return next((m for m in self.rows if m.tenant_id == tenant_id and m.manifest_id == manifest_id), None)

    def for_task(self, tenant_id: str, task_id: str, limit: int = 20) -> list[ContextManifest]:
        rows = [m for m in self.rows if m.tenant_id == tenant_id and m.task_id == task_id]
        return sorted(rows, key=lambda m: m.created_at, reverse=True)[:limit]


_COLS = ("manifest_id, tenant_id, project_id, task_id, run_id, kind, package_ref, digest, agent_role, task_type, "
         "template_id, template_version, template_source, profile, token_budget, tokens_used, reserve, included_count, "
         "dropped_count, memory_abstained, sources, items, dropped, ledger, provider_errors, created_by, created_at")


class PgManifestStore:
    """`ctx.manifests` under RLS (tenant_tx). Append-only: the app role has no UPDATE/DELETE grant."""

    def __init__(self, conn_pool: Any = None) -> None:
        self._pool = conn_pool

    def save(self, m: ContextManifest) -> None:
        from msn_ai.core.db import tenant_tx

        j = lambda v: json.dumps(v, separators=(",", ":"))  # noqa: E731
        with tenant_tx(m.tenant_id, self._pool) as conn:
            conn.execute(
                f"INSERT INTO ctx.manifests ({_COLS}) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,"
                "%s::jsonb,%s::jsonb,%s::jsonb,%s::jsonb,%s::jsonb,%s,%s)",
                (m.manifest_id, m.tenant_id, m.project_id, m.task_id, m.run_id, m.kind, m.package_ref, m.digest,
                 m.agent_role, m.task_type, m.template_id, m.template_version, m.template_source, m.profile,
                 m.token_budget, m.tokens_used, m.reserve, len(m.items), len(m.dropped), m.memory_abstained,
                 j([s.model_dump() for s in m.sources]), j([i.model_dump() for i in m.items]),
                 j([d.model_dump() for d in m.dropped]), j(m.ledger), j(m.provider_errors), m.created_by, m.created_at))

    def _row(self, r: dict[str, Any]) -> ContextManifest:
        body = {k: r[k] for k in ("manifest_id", "tenant_id", "project_id", "task_id", "run_id", "kind", "package_ref",
                                  "digest", "agent_role", "task_type", "template_id", "template_version",
                                  "template_source", "profile", "token_budget", "tokens_used", "reserve",
                                  "memory_abstained", "sources", "items", "dropped", "ledger", "provider_errors",
                                  "created_by")}
        body["created_at"] = to_iso(r["created_at"]) if not isinstance(r["created_at"], str) else r["created_at"]
        return ContextManifest.model_validate(body)

    def get(self, tenant_id: str, manifest_id: str) -> ContextManifest | None:
        from msn_ai.core.db import tenant_tx

        with tenant_tx(tenant_id, self._pool) as conn:
            r = conn.execute(f"SELECT {_COLS} FROM ctx.manifests WHERE manifest_id = %s", (manifest_id,)).fetchone()
        return self._row(r) if r else None

    def for_task(self, tenant_id: str, task_id: str, limit: int = 20) -> list[ContextManifest]:
        from msn_ai.core.db import tenant_tx

        with tenant_tx(tenant_id, self._pool) as conn:
            rows = conn.execute(f"SELECT {_COLS} FROM ctx.manifests WHERE task_id = %s ORDER BY created_at DESC LIMIT %s",
                                (task_id, limit)).fetchall()
        return [self._row(r) for r in rows]
