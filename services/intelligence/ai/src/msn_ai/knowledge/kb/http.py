"""HTTP surface of the Knowledge Infrastructure (docs/modules/knowledge.md). Mounted by the integrator from
msn_ai.http_api.create_app: `mount_knowledge(app, deps, auth)`.

  GET  /v1/knowledge/domains                              the 12 SDLC knowledge domains
  GET  /v1/knowledge/catalog?kb=&domain=&projectId=&limit= one listing over the 5 knowledge bases (knowledge.catalog)
  GET  /v1/knowledge/items?projectId=&kb=&domain=&type=&status=&limit=
  POST /v1/knowledge/items                                {itemType, itemKey, title, content, projectId?, kb?,
                                                           sdlcDomain?, status?, accessRoles?, classification?, tags?,
                                                           sourceRef?, changeNote?}                     member/lead/admin
  GET  /v1/knowledge/items/{id}                           item + every version
  POST /v1/knowledge/items/{id}/versions                  {content, changeNote?, status?, title?, expectedVersion?}
  POST /v1/knowledge/items/{id}:approve                   {version?}                          lead/admin/approver
  POST /v1/knowledge/items/{id}:supersede                 {supersededBy?}                     lead/admin/approver
  POST /v1/knowledge/items/{id}:retire                                                        lead/admin/approver
  GET  /v1/knowledge/relations?ref=&relation=&direction=
  POST /v1/knowledge/relations                            {fromRef, toRef, relation}          member/lead/admin
  DELETE /v1/knowledge/relations?fromRef=&toRef=&relation=                                    member/lead/admin
  GET  /v1/knowledge/relations:traverse?ref=&relations=&direction=&depth=
  POST /v1/knowledge/sources                              {title, kb?, sdlcDomain, projectId?, contentType,
                                                           contentBase64 (≤ 10 MiB), filename?, uri?, itemId?,
                                                           accessRoles?, sourceId?}  → ingest      member/lead/admin
  GET  /v1/knowledge/sources?projectId=&kb=&domain=
  GET  /v1/knowledge/search?q=&role=&projectId=&domains=&budget=&includeDrafts=
                                                          debug: exactly what agent role X would receive
  GET  /v1/knowledge/access/{role}                        effective role × domain access (tenant override or default)
  PUT  /v1/knowledge/access/{role}                        {reads, writes} (both empty = reset to default)   admin

Reads: viewer/auditor/member/lead/admin/approver. The tenant always comes from the credential. Knowledge text is
returned as data. `content` is returned exactly as stored (snake_case keys — the policy content models are strict).
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import logging
import re
from dataclasses import dataclass
from typing import Any, cast

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from .access import RoleDomainAccess
from .domains import DOMAIN_STAGE, ItemType, KnowledgeBase, SdlcDomain
from .ingest import MAX_BYTES, DocumentIngestor, IngestRequest, SourceStore
from .items import (
    RELATION_TYPES,
    ItemFilter,
    ItemVersion,
    KnowledgeError,
    KnowledgeItem,
    KnowledgeItemStore,
    NewItem,
    NewVersion,
)
from .retrieval import KnowledgeRetriever

log = logging.getLogger("msn_ai.http.knowledge")

READ_ROLES = ("viewer", "auditor", "member", "lead", "admin", "approver")
WRITE_ROLES = ("member", "lead", "admin")
APPROVE_ROLES = ("lead", "admin", "approver")
ADMIN_ROLES = ("admin",)
_B64_MAX = (MAX_BYTES + 2) // 3 * 4 + 1024

DOMAIN_INFO: dict[SdlcDomain, tuple[str, str]] = {
    SdlcDomain.BUSINESS: ("Business Knowledge", "Business model, business rules and processes"),
    SdlcDomain.REQUIREMENT: ("Requirement Knowledge",
                             "Functional / non-functional / user requirements and acceptance criteria"),
    SdlcDomain.PRODUCT: ("Product Knowledge", "Vision, PRD, epics, features and stories"),
    SdlcDomain.ARCHITECTURE: ("Architecture Knowledge", "System design, ADRs, components and API design"),
    SdlcDomain.DESIGN: ("Design Knowledge", "UX flows, wireframes and the design system"),
    SdlcDomain.TECHNICAL: ("Technical Knowledge", "Frameworks, libraries, coding standards, approved stack"),
    SdlcDomain.CODEBASE: ("Codebase Knowledge", "Repositories, modules, dependencies and source code"),
    SdlcDomain.DATA: ("Data Knowledge", "ERD, schemas and the data dictionary"),
    SdlcDomain.TESTING: ("Testing Knowledge", "Test plans, test cases and test results"),
    SdlcDomain.SECURITY: ("Security Knowledge", "Security policy, RBAC, vulnerabilities and compliance"),
    SdlcDomain.DEVOPS: ("DevOps Knowledge", "Infrastructure, CI/CD, environments and releases"),
    SdlcDomain.OPERATIONAL: ("Operational Knowledge", "Logs, incidents, metrics, monitoring and feedback"),
}


def camel(v: Any) -> Any:
    if isinstance(v, dict):
        return {re.sub(r"_([a-z])", lambda m: m.group(1).upper(), k): camel(x) for k, x in v.items()}
    if isinstance(v, list):
        return [camel(x) for x in v]
    return v


def item_json(it: KnowledgeItem) -> dict[str, Any]:
    d: dict[str, Any] = camel(it.model_dump(mode="json"))
    d["ref"] = it.ref
    return d


def version_json(v: ItemVersion) -> dict[str, Any]:
    d = v.model_dump(mode="json")
    content = d.pop("content")
    out: dict[str, Any] = camel(d)
    out["content"] = content
    return out


class _Body(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class CreateItemBody(_Body):
    item_type: ItemType
    item_key: str = Field(min_length=1, max_length=120)
    title: str = Field(min_length=1, max_length=300)
    content: dict[str, Any] = Field(default_factory=dict)
    project_id: str | None = None
    kb: KnowledgeBase | None = None
    sdlc_domain: SdlcDomain | None = None
    status: str = "draft"
    access_roles: list[str] = Field(default_factory=list, max_length=50)
    classification: str = "internal"
    tags: list[str] = Field(default_factory=list, max_length=50)
    source_ref: str | None = Field(default=None, max_length=500)
    change_note: str = Field(default="", max_length=2000)


class VersionBody(_Body):
    content: dict[str, Any]
    change_note: str = Field(default="", max_length=2000)
    status: str = "draft"
    title: str | None = Field(default=None, min_length=1, max_length=300)
    expected_version: int | None = None


class ApproveBody(_Body):
    version: int | None = None


class SupersedeBody(_Body):
    superseded_by: str | None = None


class RelationBody(_Body):
    from_ref: str = Field(min_length=3, max_length=500)
    to_ref: str = Field(min_length=3, max_length=500)
    relation: str


class SourceBody(_Body):
    title: str = Field(min_length=1, max_length=300)
    kb: KnowledgeBase | None = None
    sdlc_domain: SdlcDomain
    project_id: str | None = None
    content_type: str | None = Field(default=None, max_length=200)
    content_base64: str = Field(min_length=1, max_length=_B64_MAX)
    filename: str | None = Field(default=None, max_length=300)
    uri: str | None = Field(default=None, max_length=2000)
    item_id: str | None = None
    access_roles: list[str] = Field(default_factory=list, max_length=50)
    source_id: str | None = Field(default=None, max_length=120)
    #: sha256 of the original bytes the platform stored in the BlobStore (integrity check against content_base64)
    blob_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class AccessBody(_Body):
    reads: list[SdlcDomain] = Field(default_factory=list)
    writes: list[SdlcDomain] = Field(default_factory=list)


@dataclass
class KnowledgeComponents:
    items: KnowledgeItemStore
    access: RoleDomainAccess
    sources: SourceStore
    ingestor: DocumentIngestor
    retriever: KnowledgeRetriever
    pool: Any = None
    postgres: bool = False


def postgres_components(pool: Any = None, embedder: Any = None) -> KnowledgeComponents:
    """Pg-backed defaults (process-wide pool from MSN_DATABASE_URL unless `pool` is given; embedder by settings)."""
    from .access import PgRoleDomainAccess
    from .ingest import PgSourceStore, default_embedder
    from .items import PgItemStore

    e = embedder or default_embedder()
    access = PgRoleDomainAccess(pool)
    sources = PgSourceStore(pool)
    return KnowledgeComponents(items=PgItemStore(pool, access=access), access=access, sources=sources,
                               ingestor=DocumentIngestor(sources, e),
                               retriever=KnowledgeRetriever.postgres(access, e, pool), pool=pool, postgres=True)


def in_memory_components(embedder: Any = None) -> KnowledgeComponents:
    from .access import InMemoryRoleDomainAccess
    from .ingest import InMemorySourceStore
    from .items import InMemoryItemStore

    access = InMemoryRoleDomainAccess()
    items = InMemoryItemStore(access=access)
    sources = InMemorySourceStore()
    ing = DocumentIngestor(sources, embedder)
    return KnowledgeComponents(items=items, access=access, sources=sources, ingestor=ing,
                               retriever=KnowledgeRetriever.in_memory(items, sources, access, ing.embedder))


def resolve_components(deps: Any) -> KnowledgeComponents:
    """deps.knowledge_items / knowledge_access / knowledge_sources / knowledge_ingestor / knowledge_retriever /
    knowledge_embedder / knowledge_pool. Anything missing is built Pg-backed (process pool, MSN_DATABASE_URL; embedder
    by settings) unless `knowledge_items` is an InMemoryItemStore, in which case the defaults are in-memory too."""
    from .access import InMemoryRoleDomainAccess, PgRoleDomainAccess
    from .ingest import InMemorySourceStore, PgSourceStore, default_embedder
    from .items import InMemoryItemStore, PgItemStore

    pool = getattr(deps, "knowledge_pool", None)
    emb = getattr(deps, "knowledge_embedder", None)
    items = getattr(deps, "knowledge_items", None)
    postgres = not isinstance(items, InMemoryItemStore)
    access = getattr(deps, "knowledge_access", None) or (
        PgRoleDomainAccess(pool) if postgres else InMemoryRoleDomainAccess())
    items = items or PgItemStore(pool, access=access)
    sources = getattr(deps, "knowledge_sources", None) or (PgSourceStore(pool) if postgres else InMemorySourceStore())
    ingestor = getattr(deps, "knowledge_ingestor", None) or DocumentIngestor(
        sources, emb or (default_embedder() if postgres else None))
    retriever = getattr(deps, "knowledge_retriever", None)
    if retriever is None:
        retriever = (KnowledgeRetriever.postgres(access, ingestor.embedder, pool) if postgres else
                     KnowledgeRetriever.in_memory(cast(InMemoryItemStore, items),
                                                  sources if isinstance(sources, InMemorySourceStore) else None,
                                                  access, ingestor.embedder))
    return KnowledgeComponents(items=items, access=access, sources=sources, ingestor=ingestor, retriever=retriever,
                               pool=pool, postgres=postgres)


@dataclass(frozen=True)
class _SearchActor:
    tenant_id: str
    project_id: str | None
    principal: str


def mount_knowledge(app: Any, deps: Any, auth: Any) -> KnowledgeComponents:
    from fastapi import Depends, FastAPI, HTTPException
    from fastapi.responses import JSONResponse

    from msn_ai.http_api import Principal

    api: FastAPI = app
    k = resolve_components(deps)

    @api.exception_handler(KnowledgeError)
    async def _k_err(_: Any, e: KnowledgeError) -> Any:
        status = {"NOT_FOUND": 404, "FORBIDDEN": 403, "CONFLICT": 409, "ILLEGAL_TRANSITION": 409}.get(e.code, 400)
        return JSONResponse({"type": "about:blank", "title": e.code, "status": status, "detail": str(e)}, status)

    def guard(*roles: str) -> Any:
        def dep(p: Principal = Depends(auth)) -> Principal:  # noqa: B008 - FastAPI dependency injection
            if not p.roles.intersection(roles):
                raise HTTPException(403, f"requires one of {', '.join(roles)}")
            return p
        return dep

    reader, writer, approver, admin = guard(*READ_ROLES), guard(*WRITE_ROLES), guard(*APPROVE_ROLES), \
        guard(*ADMIN_ROLES)

    def must_item(tenant: str, item_id: str) -> KnowledgeItem:
        it = k.items.get(tenant, item_id)
        if it is None:
            raise KnowledgeError("NOT_FOUND", f"knowledge item {item_id} not found")
        return it

    def enum_or_400(enum: Any, value: str, name: str) -> Any:
        if not value:
            return None
        try:
            return enum(value)
        except ValueError:
            raise HTTPException(400, f"invalid {name} '{value}'") from None

    # ---- domains / catalog --------------------------------------------------------------------------------------
    @api.get("/v1/knowledge/domains")
    def domains(p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        return {"items": [{"domainId": d.value, "stageNo": DOMAIN_STAGE[d][0], "stage": DOMAIN_STAGE[d][1],
                           "title": DOMAIN_INFO[d][0], "description": DOMAIN_INFO[d][1], "position": i + 1}
                          for i, d in enumerate(SdlcDomain)],
                "knowledgeBases": [b.value for b in KnowledgeBase]}

    @api.get("/v1/knowledge/catalog")
    def catalog(kb: str = "", domain: str = "", projectId: str = "", limit: int = 200,
                p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        enum_or_400(KnowledgeBase, kb, "kb")
        enum_or_400(SdlcDomain, domain, "domain")
        limit = max(1, min(limit, 1000))
        if k.postgres:
            from msn_ai.core.db import tenant_tx

            where = ["tenant_id = %(t)s"]
            prm: dict[str, Any] = {"t": p.tenant_id, "limit": limit}
            if kb:
                where.append("kb = %(kb)s")
                prm["kb"] = kb
            if domain:
                where.append("sdlc_domain = %(d)s")
                prm["d"] = domain
            if projectId:
                where.append("(project_id = %(p)s OR project_id IS NULL)")
                prm["p"] = projectId
            from psycopg.rows import dict_row

            with tenant_tx(p.tenant_id, k.pool) as conn, conn.cursor(row_factory=dict_row) as cur:
                cur.execute(f"""SELECT kb, sdlc_domain, project_id, ref, kind, title, status, version, updated_at
                    FROM knowledge.catalog WHERE {' AND '.join(where)} ORDER BY updated_at DESC NULLS LAST, ref
                    LIMIT %(limit)s""", prm)
                rows: list[Any] = cur.fetchall()
            items = [{"kb": r["kb"], "sdlcDomain": r["sdlc_domain"], "projectId": r["project_id"], "ref": r["ref"],
                      "kind": r["kind"], "title": r["title"], "status": r["status"], "version": r["version"],
                      "updatedAt": r["updated_at"].isoformat() if r["updated_at"] else None} for r in rows]
            return {"items": items, "nextCursor": None}
        out: list[dict[str, Any]] = []
        f = ItemFilter(project_id=projectId or None, kb=KnowledgeBase(kb) if kb else None,
                       sdlc_domains=[SdlcDomain(domain)] if domain else None, limit=limit)
        for it in k.items.list_items(p.tenant_id, f):
            out.append({"kb": it.kb.value, "sdlcDomain": it.sdlc_domain.value, "projectId": it.project_id,
                        "ref": it.ref, "kind": it.item_type.value, "title": it.title, "status": it.status,
                        "version": it.current_version, "updatedAt": it.updated_at})
        for s in k.sources.list_sources(p.tenant_id, project_id=projectId or None, kb=kb or None,
                                        sdlc_domain=domain or None, limit=limit):
            out.append({"kb": s.kb.value, "sdlcDomain": s.sdlc_domain.value, "projectId": s.project_id,
                        "ref": f"ks:{s.source_id}", "kind": f"source:{s.kind}", "title": s.title, "status": s.status,
                        "version": s.version, "updatedAt": s.indexed_at or s.created_at})
        out.sort(key=lambda x: (x["updatedAt"] or "", x["ref"]), reverse=True)
        return {"items": out[:limit], "nextCursor": None}

    # ---- items --------------------------------------------------------------------------------------------------
    @api.get("/v1/knowledge/items")
    def list_items(projectId: str = "", kb: str = "", domain: str = "", type: str = "",
                   status: str = "", limit: int = 200, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        if status and status not in ("draft", "proposed", "approved", "superseded", "retired"):
            raise HTTPException(400, f"invalid status '{status}'")
        f = ItemFilter(project_id=projectId or None, kb=enum_or_400(KnowledgeBase, kb, "kb"),
                       sdlc_domains=[enum_or_400(SdlcDomain, domain, "domain")] if domain else None,
                       item_type=enum_or_400(ItemType, type, "type"),
                       statuses=[status] if status else None, limit=max(1, min(limit, 1000)))  # type: ignore[list-item]
        return {"items": [item_json(i) for i in k.items.list_items(p.tenant_id, f)], "nextCursor": None}

    @api.post("/v1/knowledge/items", status_code=201)
    def create_item(body: CreateItemBody, p: Principal = Depends(writer)) -> dict[str, Any]:  # noqa: B008
        try:
            new = NewItem.model_validate(body.model_dump())
        except ValueError as exc:
            raise HTTPException(400, str(exc)[:500]) from None
        it = k.items.create(p.tenant_id, new, p.principal)
        v = k.items.get_version(p.tenant_id, it.item_id, it.current_version)
        return {**item_json(it), "currentVersionDetail": version_json(v) if v else None}

    @api.get("/v1/knowledge/items/{item_id}")
    def get_item(item_id: str, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        it = must_item(p.tenant_id, item_id)
        rels = k.items.relations(p.tenant_id, it.ref)
        return {"item": item_json(it), "versions": [version_json(v) for v in k.items.history(p.tenant_id, item_id)],
                "relations": [camel(r.model_dump(mode="json")) for r in rels]}

    @api.post("/v1/knowledge/items/{item_id}/versions", status_code=201)
    def add_version(item_id: str, body: VersionBody, p: Principal = Depends(writer)) -> dict[str, Any]:  # noqa: B008
        try:
            nv = NewVersion.model_validate(body.model_dump())
        except ValueError as exc:
            raise HTTPException(400, str(exc)[:500]) from None
        it, v = k.items.add_version(p.tenant_id, item_id, nv, p.principal)
        return {"item": item_json(it), "version": version_json(v)}

    @api.post("/v1/knowledge/items/{item_id}:approve")
    def approve(item_id: str, body: ApproveBody | None = None,
                p: Principal = Depends(approver)) -> dict[str, Any]:  # noqa: B008
        return item_json(k.items.approve(p.tenant_id, item_id, p.principal, version=body.version if body else None))

    @api.post("/v1/knowledge/items/{item_id}:supersede")
    def supersede(item_id: str, body: SupersedeBody | None = None,
                  p: Principal = Depends(approver)) -> dict[str, Any]:  # noqa: B008
        return item_json(k.items.supersede(p.tenant_id, item_id, p.principal,
                                           superseded_by=body.superseded_by if body else None))

    @api.post("/v1/knowledge/items/{item_id}:retire")
    def retire(item_id: str, p: Principal = Depends(approver)) -> dict[str, Any]:  # noqa: B008
        return item_json(k.items.retire(p.tenant_id, item_id, p.principal))

    # ---- relations ----------------------------------------------------------------------------------------------
    def direction_of(v: str) -> Any:
        if v not in ("out", "in", "both"):
            raise HTTPException(400, "direction must be out | in | both")
        return v

    @api.get("/v1/knowledge/relations")
    def relations(ref: str = "", relation: str = "", direction: str = "both",
                  p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        if relation and relation not in RELATION_TYPES:
            raise HTTPException(400, f"invalid relation '{relation}'")
        rows = k.items.relations(p.tenant_id, ref or None, relation or None, direction_of(direction))
        return {"items": [camel(r.model_dump(mode="json")) for r in rows]}

    @api.post("/v1/knowledge/relations", status_code=201)
    def add_relation(body: RelationBody, p: Principal = Depends(writer)) -> dict[str, Any]:  # noqa: B008
        r = k.items.add_relation(p.tenant_id, body.from_ref, body.to_ref, body.relation, p.principal)
        out: dict[str, Any] = camel(r.model_dump(mode="json"))
        return out

    @api.delete("/v1/knowledge/relations")
    def remove_relation(fromRef: str, toRef: str, relation: str,
                        p: Principal = Depends(writer)) -> dict[str, Any]:  # noqa: B008
        return {"removed": k.items.remove_relation(p.tenant_id, fromRef, toRef, relation)}

    @api.get("/v1/knowledge/relations:traverse")
    def traverse(ref: str, relations: str = "", direction: str = "out", depth: int = 2,
                 p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        rels = [r.strip() for r in relations.split(",") if r.strip()] or None
        hits = k.items.traverse(p.tenant_id, ref, rels, direction_of(direction), max(1, min(depth, 6)))
        return {"ref": ref, "items": [{"ref": h.ref, "depth": h.depth} for h in hits]}

    # ---- sources ------------------------------------------------------------------------------------------------
    @api.post("/v1/knowledge/sources", status_code=201)
    def ingest(body: SourceBody, p: Principal = Depends(writer)) -> dict[str, Any]:  # noqa: B008
        try:
            data = base64.b64decode(body.content_base64, validate=True)
        except (binascii.Error, ValueError):
            raise HTTPException(400, "contentBase64 is not valid base64") from None
        if len(data) > MAX_BYTES:
            raise HTTPException(413, f"document exceeds {MAX_BYTES} bytes")
        if not data:
            raise HTTPException(400, "empty document")
        if body.blob_sha256 is not None and hashlib.sha256(data).hexdigest() != body.blob_sha256:
            raise HTTPException(400, "blobSha256 does not match the uploaded bytes")
        if body.item_id is not None:
            must_item(p.tenant_id, body.item_id)
        req = IngestRequest(tenant_id=p.tenant_id, title=body.title, data=data, content_type=body.content_type,
                            filename=body.filename, kb=body.kb, sdlc_domain=body.sdlc_domain,
                            project_id=body.project_id, item_id=body.item_id, uri=body.uri,
                            access_roles=body.access_roles, created_by=p.principal, source_id=body.source_id)
        res = k.ingestor.ingest(req)
        src = res.source
        # flat fields = the platform ingest contract (src/knowledge/ai.client.ts); `source` = the full record
        return {"source": camel(src.model_dump(mode="json")), "unchanged": res.unchanged,
                "flaggedChunks": res.flagged_chunks, "warnings": res.warnings,
                "sourceId": src.source_id, "status": src.status, "extractor": src.extractor,
                "chunkCount": src.chunk_count, "error": src.error}

    @api.get("/v1/knowledge/sources")
    def sources(projectId: str = "", kb: str = "", domain: str = "", limit: int = 200,
                p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        enum_or_400(KnowledgeBase, kb, "kb")
        enum_or_400(SdlcDomain, domain, "domain")
        rows = k.sources.list_sources(p.tenant_id, project_id=projectId or None, kb=kb or None,
                                      sdlc_domain=domain or None, limit=max(1, min(limit, 1000)))
        return {"items": [camel(s.model_dump(mode="json")) for s in rows], "nextCursor": None}

    # ---- search (debug: what role X receives) -------------------------------------------------------------------
    @api.get("/v1/knowledge/search")
    def search(role: str, q: str = "", projectId: str = "", domains: str = "", budget: int = 2000,
               includeDrafts: bool = False, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        readable = k.retriever.readable_domains(tenant_id=p.tenant_id, role=role)
        want = [d.strip() for d in domains.split(",") if d.strip()] or readable
        actor = _SearchActor(p.tenant_id, projectId or None, p.principal)
        snippets = k.retriever.search(actor=actor, role=role, domains=want, query=q,
                                      token_budget=max(0, min(budget, 50_000)), include_drafts=includeDrafts)
        return {"role": role, "readableDomains": readable,
                "domains": sorted(set(want) & set(readable)),
                "snippets": [camel(s.model_dump(mode="json")) for s in snippets]}

    # ---- role × domain access -----------------------------------------------------------------------------------
    def role_name(role: str) -> str:
        if not re.fullmatch(r"[a-z][a-z_]{0,63}", role):
            raise HTTPException(400, f"invalid role '{role}'")
        return role

    @api.get("/v1/knowledge/access/{role}")
    def get_access(role: str, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        return k.access.access(p.tenant_id, role_name(role)).to_dict()

    @api.put("/v1/knowledge/access/{role}")
    def put_access(role: str, body: AccessBody, p: Principal = Depends(admin)) -> dict[str, Any]:  # noqa: B008
        r = role_name(role)
        if not body.reads and not body.writes:
            return k.access.reset_role_access(p.tenant_id, r).to_dict()
        return k.access.set_role_access(p.tenant_id, r, body.reads, body.writes, p.principal).to_dict()

    return k


__all__ = [
    "ADMIN_ROLES",
    "APPROVE_ROLES",
    "READ_ROLES",
    "WRITE_ROLES",
    "KnowledgeComponents",
    "in_memory_components",
    "mount_knowledge",
    "postgres_components",
    "resolve_components",
]
