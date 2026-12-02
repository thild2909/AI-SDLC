"""Knowledge items + immutable versions + typed relations (docs/modules/knowledge.md; migration 0050
knowledge.items / item_versions / relations).

Rules enforced here (both stores share them through `_prepare_*` helpers):
  * content validates against the item type's model (`content.validate_content`) and is stored canonically; the
    version body is `content.render_body` unless the caller supplies the extracted text of a document
  * kb/scope: `organization` ⇔ `project_id is None`; organization item types (coding standard, tech stack, license
    policy, security policy, compliance control) default to the organization KB when no project is given
  * versions are immutable; `content_hash` = sha256 of the canonical JSON (sorted keys) — adding a version with the
    current hash is a no-op; a new version bumps `current_version` and puts the item back to draft (or proposed)
  * approval needs a HUMAN principal (`memory.governance.admission.is_agent_actor`: an `agent:` principal or an agent
    run is rejected); approving freezes `approved_version` — later drafts do not change what is served as approved
  * superseded / retired items are terminal for edits
  * an optional (role, RoleDomainAccess) pair enforces the role × domain write matrix for agent writers

Relations use refs `<scheme>:<id>` (ki:/kg:/mem:/wi:/adr:/spec:/req:/ks:); `traverse` is a bounded breadth walk
(recursive CTE in Postgres, BFS in memory) returning each reached ref once at its minimum depth.
"""
from __future__ import annotations

import hashlib
import json
import threading
import uuid
from collections import deque
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Any, Literal, Protocol, cast

from psycopg import Connection, errors
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool
from pydantic import BaseModel, ConfigDict, Field

from msn_ai.core.db import connect_kwargs, tenant_tx

from .content import ContentError, content_dict, render_body, validate_content
from .domains import ITEM_DOMAIN, ItemType, KnowledgeBase, SdlcDomain

ItemStatus = Literal["draft", "proposed", "approved", "superseded", "retired"]
Classification = Literal["public", "internal", "confidential", "restricted"]
RelationType = Literal["decomposed_into", "implemented_by", "produces", "verified_by", "execution_result",
                       "derived_from", "constrains", "supersedes", "references", "applies_to", "documents", "covers"]
Direction = Literal["out", "in", "both"]
RELATION_TYPES: tuple[str, ...] = ("decomposed_into", "implemented_by", "produces", "verified_by", "execution_result",
                                   "derived_from", "constrains", "supersedes", "references", "applies_to", "documents",
                                   "covers")
TERMINAL: frozenset[str] = frozenset({"superseded", "retired"})
MAX_TRAVERSE_DEPTH = 6


class KnowledgeError(Exception):
    """Typed failure of a knowledge operation. Codes: NOT_FOUND, FORBIDDEN, CONFLICT, INVALID, ILLEGAL_TRANSITION."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _iso(v: Any) -> str | None:
    if v is None:
        return None
    if isinstance(v, datetime):
        return v.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return str(v)


def canonical_hash(content: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(content, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
                          .encode("utf-8")).hexdigest()


def is_human_principal(principal: str, agent_run_id: str | None = None) -> bool:
    """Same decision as the memory plane (memory.governance.admission.is_agent_actor), applied to a bare principal."""
    from msn_ai.core.vocabulary import AgentRole
    from msn_ai.memory.governance.admission import is_agent_actor
    from msn_ai.memory.types import MemoryActor

    if not principal:
        return False
    actor = MemoryActor(tenant_id="_", principal=principal, agent_run_id=agent_run_id, role=AgentRole.REVIEWER)
    return not is_agent_actor(actor)


def item_ref(item_id: str) -> str:
    return f"ki:{item_id}"


# ---------------------------------------------------------------- models
class _M(BaseModel):
    model_config = ConfigDict(extra="forbid")


class KnowledgeItem(_M):
    tenant_id: str
    item_id: str
    project_id: str | None = None
    kb: KnowledgeBase
    sdlc_domain: SdlcDomain
    item_type: ItemType
    item_key: str
    title: str
    status: ItemStatus = "draft"
    current_version: int = 1
    approved_version: int | None = None
    access_roles: list[str] = Field(default_factory=list)
    classification: Classification = "internal"
    tags: list[str] = Field(default_factory=list)
    source_ref: str | None = None
    created_by: str
    approved_by: str | None = None
    approved_at: str | None = None
    created_at: str
    updated_at: str

    @property
    def ref(self) -> str:
        return item_ref(self.item_id)


class ItemVersion(_M):
    tenant_id: str
    item_id: str
    version: int
    content: dict[str, Any] = Field(default_factory=dict)
    body: str = ""
    blob_sha256: str | None = None
    content_type: str | None = None
    content_hash: str
    change_note: str = ""
    source_event: str | None = None
    created_by: str
    created_at: str


class Relation(_M):
    tenant_id: str
    from_ref: str
    to_ref: str
    relation: RelationType
    created_by: str
    created_at: str


class RelationHit(_M):
    ref: str
    depth: int


class NewItem(_M):
    """Input of `create`. `kb` / `sdlc_domain` default from the item type and project scope."""

    item_type: ItemType
    item_key: str = Field(min_length=1, max_length=120)
    title: str = Field(min_length=1, max_length=300)
    content: dict[str, Any] = Field(default_factory=dict)
    project_id: str | None = None
    kb: KnowledgeBase | None = None
    sdlc_domain: SdlcDomain | None = None
    status: Literal["draft", "proposed"] = "draft"
    access_roles: list[str] = Field(default_factory=list)
    classification: Classification = "internal"
    tags: list[str] = Field(default_factory=list)
    source_ref: str | None = None
    change_note: str = ""
    source_event: str | None = None
    #: rendered text override (e.g. the extracted text of an ingested document); default = render_body(content)
    body: str | None = None
    blob_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    content_type: str | None = None


class NewVersion(_M):
    content: dict[str, Any]
    change_note: str = ""
    source_event: str | None = None
    status: Literal["draft", "proposed"] = "draft"
    title: str | None = Field(default=None, min_length=1, max_length=300)
    body: str | None = None
    blob_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    content_type: str | None = None
    #: optimistic concurrency: the version the caller edited (None = do not check)
    expected_version: int | None = None


class ItemFilter(_M):
    #: project scope: items of this project; with `include_organization` also organization items. None = no filter.
    project_id: str | None = None
    include_organization: bool = True
    kb: KnowledgeBase | None = None
    sdlc_domains: list[SdlcDomain] | None = None
    item_type: ItemType | None = None
    statuses: list[ItemStatus] | None = None
    limit: int = Field(default=200, ge=1, le=1000)


# ---------------------------------------------------------------- shared rules
def _scope(new: NewItem) -> tuple[KnowledgeBase, str | None]:
    kb = new.kb
    if kb is None:
        # no project → organization KB (the natural home of ORGANIZATION_TYPES); a project → project KB
        kb = KnowledgeBase.ORGANIZATION if new.project_id is None else KnowledgeBase.PROJECT
    if (kb is KnowledgeBase.ORGANIZATION) != (new.project_id is None):
        raise KnowledgeError("INVALID", "kb 'organization' requires no project_id; every other kb requires one")
    return kb, new.project_id


def _materialize(item_type: ItemType, content: dict[str, Any], title: str,
                 body: str | None) -> tuple[dict[str, Any], str, str]:
    try:
        model = validate_content(item_type, content)
    except ContentError as exc:
        raise KnowledgeError("INVALID", str(exc)) from None
    canon = content_dict(model)
    text = body if body is not None else render_body(item_type, model, title)
    return canon, text, canonical_hash(canon)


class _WriteGuard:
    """Optional role × domain write enforcement (agent writers)."""

    def __init__(self, access: Any = None) -> None:
        self.access = access

    def check(self, tenant_id: str, role: str | None, domain: SdlcDomain) -> None:
        if role is None or self.access is None:
            return
        if domain not in self.access.writable(tenant_id, role):
            raise KnowledgeError("FORBIDDEN", f"role '{role}' may not write '{domain.value}' knowledge")


# ---------------------------------------------------------------- port
class KnowledgeItemStore(Protocol):
    def create(self, tenant_id: str, new: NewItem, created_by: str, *, role: str | None = None) -> KnowledgeItem: ...

    def add_version(self, tenant_id: str, item_id: str, v: NewVersion, created_by: str, *,
                    role: str | None = None) -> tuple[KnowledgeItem, ItemVersion]: ...

    def approve(self, tenant_id: str, item_id: str, approver: str, *, version: int | None = None,
                agent_run_id: str | None = None) -> KnowledgeItem: ...

    def supersede(self, tenant_id: str, item_id: str, by: str, *, superseded_by: str | None = None) -> KnowledgeItem: ...

    def retire(self, tenant_id: str, item_id: str, by: str) -> KnowledgeItem: ...

    def get(self, tenant_id: str, item_id: str) -> KnowledgeItem | None: ...

    def get_version(self, tenant_id: str, item_id: str, version: int | None = None) -> ItemVersion | None: ...

    def history(self, tenant_id: str, item_id: str) -> list[ItemVersion]: ...

    def list_items(self, tenant_id: str, f: ItemFilter | None = None) -> list[KnowledgeItem]: ...

    def add_relation(self, tenant_id: str, from_ref: str, to_ref: str, relation: str, by: str) -> Relation: ...

    def remove_relation(self, tenant_id: str, from_ref: str, to_ref: str, relation: str) -> bool: ...

    def relations(self, tenant_id: str, ref: str | None = None, relation: str | None = None,
                  direction: Direction = "both") -> list[Relation]: ...

    def traverse(self, tenant_id: str, ref: str, relations: Sequence[str] | None = None, direction: Direction = "out",
                 depth: int = 2) -> list[RelationHit]: ...


def _check_relation(from_ref: str, to_ref: str, relation: str) -> None:
    import re

    rx = re.compile(r"^[a-z]+:.+$")
    if not rx.match(from_ref) or not rx.match(to_ref):
        raise KnowledgeError("INVALID", "refs must look like '<scheme>:<id>' (ki:, kg:, mem:, wi:, adr:, spec: …)")
    if from_ref == to_ref:
        raise KnowledgeError("INVALID", "self relations are not allowed")
    if relation not in RELATION_TYPES:
        raise KnowledgeError("INVALID", f"unknown relation '{relation}'")


def _rels(relations: Sequence[str] | None) -> list[str]:
    rels = list(relations) if relations else list(RELATION_TYPES)
    bad = [r for r in rels if r not in RELATION_TYPES]
    if bad:
        raise KnowledgeError("INVALID", f"unknown relation(s): {', '.join(bad)}")
    return rels


def _new_id() -> str:
    return f"ki_{uuid.uuid4().hex[:24]}"


# ================================================================ in-memory
class InMemoryItemStore:
    """Process-local store (tests / offline dev) with the same semantics as `PgItemStore`."""

    def __init__(self, *, access: Any = None, new_id: Callable[[], str] = _new_id,
                 clock: Callable[[], str] = _now) -> None:
        self._items: dict[tuple[str, str], KnowledgeItem] = {}
        self._versions: dict[tuple[str, str], list[ItemVersion]] = {}
        self._relations: dict[tuple[str, str, str, str], Relation] = {}
        self._guard = _WriteGuard(access)
        self._new_id, self._clock = new_id, clock
        self._lock = threading.RLock()

    def _must(self, tenant_id: str, item_id: str) -> KnowledgeItem:
        it = self._items.get((tenant_id, item_id))
        if it is None:
            raise KnowledgeError("NOT_FOUND", f"knowledge item {item_id} not found")
        return it

    def create(self, tenant_id: str, new: NewItem, created_by: str, *, role: str | None = None) -> KnowledgeItem:
        kb, project_id = _scope(new)
        domain = new.sdlc_domain or ITEM_DOMAIN[new.item_type]
        self._guard.check(tenant_id, role, domain)
        canon, body, h = _materialize(new.item_type, new.content, new.title, new.body)
        with self._lock:
            for it in self._items.values():
                if (it.tenant_id == tenant_id and it.project_id == project_id and it.item_type == new.item_type
                        and it.item_key == new.item_key):
                    raise KnowledgeError("CONFLICT", f"{new.item_type.value} '{new.item_key}' already exists")
            now = self._clock()
            item = KnowledgeItem(
                tenant_id=tenant_id, item_id=self._new_id(), project_id=project_id, kb=kb, sdlc_domain=domain,
                item_type=new.item_type, item_key=new.item_key, title=new.title, status=new.status,
                access_roles=list(new.access_roles), classification=new.classification, tags=list(new.tags),
                source_ref=new.source_ref, created_by=created_by, created_at=now, updated_at=now)
            self._items[(tenant_id, item.item_id)] = item
            self._versions[(tenant_id, item.item_id)] = [ItemVersion(
                tenant_id=tenant_id, item_id=item.item_id, version=1, content=canon, body=body,
                blob_sha256=new.blob_sha256, content_type=new.content_type, content_hash=h,
                change_note=new.change_note, source_event=new.source_event, created_by=created_by, created_at=now)]
            return item.model_copy()

    def add_version(self, tenant_id: str, item_id: str, v: NewVersion, created_by: str, *,
                    role: str | None = None) -> tuple[KnowledgeItem, ItemVersion]:
        with self._lock:
            it = self._must(tenant_id, item_id)
            self._guard.check(tenant_id, role, it.sdlc_domain)
            if it.status in TERMINAL:
                raise KnowledgeError("ILLEGAL_TRANSITION", f"item {item_id} is {it.status}")
            if v.expected_version is not None and v.expected_version != it.current_version:
                raise KnowledgeError("CONFLICT", f"item {item_id} is at version {it.current_version}")
            title = v.title or it.title
            canon, body, h = _materialize(it.item_type, v.content, title, v.body)
            versions = self._versions[(tenant_id, item_id)]
            if versions[-1].content_hash == h and title == it.title:
                return it.model_copy(), versions[-1].model_copy()
            now = self._clock()
            ver = ItemVersion(tenant_id=tenant_id, item_id=item_id, version=it.current_version + 1, content=canon,
                              body=body, blob_sha256=v.blob_sha256, content_type=v.content_type, content_hash=h,
                              change_note=v.change_note, source_event=v.source_event, created_by=created_by,
                              created_at=now)
            versions.append(ver)
            upd = it.model_copy(update={"current_version": ver.version, "status": v.status, "title": title,
                                        "updated_at": now})
            self._items[(tenant_id, item_id)] = upd
            return upd.model_copy(), ver.model_copy()

    def approve(self, tenant_id: str, item_id: str, approver: str, *, version: int | None = None,
                agent_run_id: str | None = None) -> KnowledgeItem:
        if not is_human_principal(approver, agent_run_id):
            raise KnowledgeError("FORBIDDEN", "knowledge items are approved by a human principal, never an agent")
        with self._lock:
            it = self._must(tenant_id, item_id)
            if it.status in TERMINAL:
                raise KnowledgeError("ILLEGAL_TRANSITION", f"item {item_id} is {it.status}")
            if version is not None and version != it.current_version:
                raise KnowledgeError("CONFLICT", f"only the current version ({it.current_version}) can be approved")
            now = self._clock()
            upd = it.model_copy(update={"status": "approved", "approved_version": it.current_version,
                                        "approved_by": approver, "approved_at": now, "updated_at": now})
            self._items[(tenant_id, item_id)] = upd
            return upd.model_copy()

    def _terminal(self, tenant_id: str, item_id: str, status: ItemStatus) -> KnowledgeItem:
        with self._lock:
            it = self._must(tenant_id, item_id)
            if it.status in TERMINAL:
                raise KnowledgeError("ILLEGAL_TRANSITION", f"item {item_id} is already {it.status}")
            upd = it.model_copy(update={"status": status, "updated_at": self._clock()})
            self._items[(tenant_id, item_id)] = upd
            return upd.model_copy()

    def supersede(self, tenant_id: str, item_id: str, by: str, *, superseded_by: str | None = None) -> KnowledgeItem:
        if superseded_by is not None:
            self._must(tenant_id, superseded_by)
        out = self._terminal(tenant_id, item_id, "superseded")
        if superseded_by is not None:
            self.add_relation(tenant_id, item_ref(superseded_by), item_ref(item_id), "supersedes", by)
        return out

    def retire(self, tenant_id: str, item_id: str, by: str) -> KnowledgeItem:
        return self._terminal(tenant_id, item_id, "retired")

    def get(self, tenant_id: str, item_id: str) -> KnowledgeItem | None:
        it = self._items.get((tenant_id, item_id))
        return it.model_copy() if it else None

    def get_version(self, tenant_id: str, item_id: str, version: int | None = None) -> ItemVersion | None:
        it = self._items.get((tenant_id, item_id))
        if it is None:
            return None
        want = version or it.current_version
        return next((v.model_copy() for v in self._versions[(tenant_id, item_id)] if v.version == want), None)

    def history(self, tenant_id: str, item_id: str) -> list[ItemVersion]:
        return [v.model_copy() for v in self._versions.get((tenant_id, item_id), [])]

    def list_items(self, tenant_id: str, f: ItemFilter | None = None) -> list[KnowledgeItem]:
        f = f or ItemFilter()
        out: list[KnowledgeItem] = []
        for it in self._items.values():
            if it.tenant_id != tenant_id:
                continue
            if f.project_id is not None and not (it.project_id == f.project_id
                                                 or (f.include_organization and it.project_id is None)):
                continue
            if f.kb is not None and it.kb != f.kb:
                continue
            if f.sdlc_domains is not None and it.sdlc_domain not in f.sdlc_domains:
                continue
            if f.item_type is not None and it.item_type != f.item_type:
                continue
            if f.statuses is not None and it.status not in f.statuses:
                continue
            out.append(it.model_copy())
        out.sort(key=lambda i: (i.updated_at, i.item_id), reverse=True)
        return out[: f.limit]

    def add_relation(self, tenant_id: str, from_ref: str, to_ref: str, relation: str, by: str) -> Relation:
        _check_relation(from_ref, to_ref, relation)
        key = (tenant_id, from_ref, to_ref, relation)
        with self._lock:
            if key not in self._relations:
                self._relations[key] = Relation(tenant_id=tenant_id, from_ref=from_ref, to_ref=to_ref,
                                                relation=cast(RelationType, relation), created_by=by,
                                                created_at=self._clock())
            return self._relations[key].model_copy()

    def remove_relation(self, tenant_id: str, from_ref: str, to_ref: str, relation: str) -> bool:
        with self._lock:
            return self._relations.pop((tenant_id, from_ref, to_ref, relation), None) is not None

    def relations(self, tenant_id: str, ref: str | None = None, relation: str | None = None,
                  direction: Direction = "both") -> list[Relation]:
        out = []
        for r in self._relations.values():
            if r.tenant_id != tenant_id or (relation is not None and r.relation != relation):
                continue
            if ref is not None:
                hit = ((direction in ("out", "both") and r.from_ref == ref)
                       or (direction in ("in", "both") and r.to_ref == ref))
                if not hit:
                    continue
            out.append(r.model_copy())
        return sorted(out, key=lambda r: (r.from_ref, r.relation, r.to_ref))

    def traverse(self, tenant_id: str, ref: str, relations: Sequence[str] | None = None, direction: Direction = "out",
                 depth: int = 2) -> list[RelationHit]:
        depth = max(0, min(int(depth), MAX_TRAVERSE_DEPTH))
        rels = set(_rels(relations))
        edges = [r for r in self._relations.values() if r.tenant_id == tenant_id and r.relation in rels]
        seen: dict[str, int] = {ref: 0}
        q: deque[tuple[str, int]] = deque([(ref, 0)])
        while q:
            cur, d = q.popleft()
            if d >= depth:
                continue
            nxt: list[str] = []
            for e in edges:
                if direction in ("out", "both") and e.from_ref == cur:
                    nxt.append(e.to_ref)
                if direction in ("in", "both") and e.to_ref == cur:
                    nxt.append(e.from_ref)
            for n in nxt:
                if n not in seen:
                    seen[n] = d + 1
                    q.append((n, d + 1))
        return sorted((RelationHit(ref=r, depth=d) for r, d in seen.items() if r != ref),
                      key=lambda h: (h.depth, h.ref))

    # --- retrieval support -------------------------------------------------------------------------------------
    def all_versions(self) -> Iterator[tuple[KnowledgeItem, list[ItemVersion]]]:
        for key, it in list(self._items.items()):
            yield it, self._versions.get(key, [])


# ================================================================ PostgreSQL
Row = dict[str, Any]
_ITEM_COLS = ("tenant_id, item_id, project_id, kb, sdlc_domain, item_type, item_key, title, status, current_version, "
              "approved_version, access_roles, classification, tags, source_ref, created_by, approved_by, approved_at, "
              "created_at, updated_at")
_VER_COLS = ("tenant_id, item_id, version, content, body, blob_sha256, content_type, content_hash, change_note, "
             "source_event, created_by, created_at")


def _to_item(r: Row) -> KnowledgeItem:
    return KnowledgeItem(
        tenant_id=r["tenant_id"], item_id=r["item_id"], project_id=r["project_id"], kb=KnowledgeBase(r["kb"]),
        sdlc_domain=SdlcDomain(r["sdlc_domain"]), item_type=ItemType(r["item_type"]), item_key=r["item_key"],
        title=r["title"], status=r["status"], current_version=int(r["current_version"]),
        approved_version=r["approved_version"], access_roles=list(r["access_roles"] or []),
        classification=r["classification"], tags=list(r["tags"] or []), source_ref=r["source_ref"],
        created_by=r["created_by"], approved_by=r["approved_by"], approved_at=_iso(r["approved_at"]),
        created_at=_iso(r["created_at"]) or "", updated_at=_iso(r["updated_at"]) or "")


def _to_version(r: Row) -> ItemVersion:
    content = r["content"]
    if isinstance(content, str):
        content = json.loads(content)
    return ItemVersion(
        tenant_id=r["tenant_id"], item_id=r["item_id"], version=int(r["version"]), content=content or {},
        body=r["body"] or "", blob_sha256=r["blob_sha256"], content_type=r["content_type"],
        content_hash=r["content_hash"], change_note=r["change_note"] or "", source_event=r["source_event"],
        created_by=r["created_by"], created_at=_iso(r["created_at"]) or "")


def _to_relation(r: Row) -> Relation:
    return Relation(tenant_id=r["tenant_id"], from_ref=r["from_ref"], to_ref=r["to_ref"], relation=r["relation"],
                    created_by=r["created_by"], created_at=_iso(r["created_at"]) or "")


class PgStore:
    """Shared PostgreSQL plumbing: every statement runs in `tenant_tx` (RLS, role aeip_app) and binds tenant_id."""

    def __init__(self, pool: ConnectionPool | None = None) -> None:
        self._pool = pool  # None = the process-wide pool (msn_ai.core.db.pool, MSN_DATABASE_URL)
        self._owns_pool = False

    @classmethod
    def connect(cls, url: str, *, min_size: int = 1, max_size: int = 5, **kw: Any) -> Any:
        store = cls(ConnectionPool(url, min_size=min_size, max_size=max_size, kwargs={"row_factory": dict_row, **connect_kwargs(url)},
                                   open=True), **kw)
        store._owns_pool = True
        return store

    @property
    def pool(self) -> ConnectionPool | None:
        return self._pool

    def close(self) -> None:
        if self._owns_pool and self._pool is not None:
            self._pool.close()

    @contextmanager
    def _tx(self, tenant_id: str) -> Iterator[Connection[Any]]:
        with tenant_tx(tenant_id, self._pool) as conn:
            yield conn

    @staticmethod
    def _q(conn: Connection[Any], sql: str, params: Any = None) -> list[Row]:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(cast(Any, sql), params)
            return cur.fetchall() if cur.description else []

    def _read(self, tenant_id: str, sql: str, params: Any = None) -> list[Row]:
        with self._tx(tenant_id) as conn:
            return self._q(conn, sql, params)


class PgItemStore(PgStore):
    def __init__(self, pool: ConnectionPool | None = None, *, access: Any = None,
                 new_id: Callable[[], str] = _new_id) -> None:
        super().__init__(pool)
        self._guard = _WriteGuard(access)
        self._new_id = new_id

    def purge_tenant(self, tenant_id: str) -> None:
        """Test cleanup / tenant offboarding (item_versions are immutable for aeip_app: purge needs the owner role,
        so this runs WITHOUT `SET ROLE` but still scoped to one tenant)."""
        from msn_ai.core.db import system_tx

        with system_tx(self._pool) as conn:
            for t in ("relations", "chunks", "sources", "item_versions", "items", "code_chunks",
                      "role_domain_access"):
                self._q(conn, f"DELETE FROM knowledge.{t} WHERE tenant_id = %s", (tenant_id,))

    def _lock_item(self, conn: Connection[Any], tenant_id: str, item_id: str) -> KnowledgeItem:
        rows = self._q(conn, f"SELECT {_ITEM_COLS} FROM knowledge.items WHERE tenant_id = %s AND item_id = %s "
                             "FOR UPDATE", (tenant_id, item_id))
        if not rows:
            raise KnowledgeError("NOT_FOUND", f"knowledge item {item_id} not found")
        return _to_item(rows[0])

    def create(self, tenant_id: str, new: NewItem, created_by: str, *, role: str | None = None) -> KnowledgeItem:
        kb, project_id = _scope(new)
        domain = new.sdlc_domain or ITEM_DOMAIN[new.item_type]
        self._guard.check(tenant_id, role, domain)
        canon, body, h = _materialize(new.item_type, new.content, new.title, new.body)
        item_id = self._new_id()
        try:
            with self._tx(tenant_id) as conn:
                rows = self._q(conn, f"""INSERT INTO knowledge.items (tenant_id, item_id, project_id, kb, sdlc_domain,
                    item_type, item_key, title, status, access_roles, classification, tags, source_ref, created_by)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING {_ITEM_COLS}""",
                               (tenant_id, item_id, project_id, kb.value, domain.value, new.item_type.value,
                                new.item_key, new.title, new.status, list(new.access_roles), new.classification,
                                list(new.tags), new.source_ref, created_by))
                self._q(conn, """INSERT INTO knowledge.item_versions (tenant_id, item_id, version, content, body,
                    blob_sha256, content_type, content_hash, change_note, source_event, created_by)
                    VALUES (%s, %s, 1, %s, %s, %s, %s, %s, %s, %s, %s)""",
                        (tenant_id, item_id, Jsonb(canon), body, new.blob_sha256, new.content_type, h,
                         new.change_note, new.source_event, created_by))
        except errors.UniqueViolation:
            raise KnowledgeError("CONFLICT", f"{new.item_type.value} '{new.item_key}' already exists") from None
        except errors.ForeignKeyViolation as exc:
            raise KnowledgeError("INVALID", f"unknown reference: {exc.diag.message_primary}") from None
        return _to_item(rows[0])

    def add_version(self, tenant_id: str, item_id: str, v: NewVersion, created_by: str, *,
                    role: str | None = None) -> tuple[KnowledgeItem, ItemVersion]:
        with self._tx(tenant_id) as conn:
            it = self._lock_item(conn, tenant_id, item_id)
            self._guard.check(tenant_id, role, it.sdlc_domain)
            if it.status in TERMINAL:
                raise KnowledgeError("ILLEGAL_TRANSITION", f"item {item_id} is {it.status}")
            if v.expected_version is not None and v.expected_version != it.current_version:
                raise KnowledgeError("CONFLICT", f"item {item_id} is at version {it.current_version}")
            title = v.title or it.title
            canon, body, h = _materialize(it.item_type, v.content, title, v.body)
            cur = self._q(conn, f"SELECT {_VER_COLS} FROM knowledge.item_versions WHERE tenant_id = %s "
                                "AND item_id = %s AND version = %s", (tenant_id, item_id, it.current_version))
            if cur and cur[0]["content_hash"] == h and title == it.title:
                return it, _to_version(cur[0])
            n = it.current_version + 1
            vrows = self._q(conn, f"""INSERT INTO knowledge.item_versions (tenant_id, item_id, version, content, body,
                blob_sha256, content_type, content_hash, change_note, source_event, created_by)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING {_VER_COLS}""",
                            (tenant_id, item_id, n, Jsonb(canon), body, v.blob_sha256, v.content_type, h,
                             v.change_note, v.source_event, created_by))
            irows = self._q(conn, f"""UPDATE knowledge.items SET current_version = %s, status = %s, title = %s,
                updated_at = now() WHERE tenant_id = %s AND item_id = %s RETURNING {_ITEM_COLS}""",
                            (n, v.status, title, tenant_id, item_id))
        return _to_item(irows[0]), _to_version(vrows[0])

    def approve(self, tenant_id: str, item_id: str, approver: str, *, version: int | None = None,
                agent_run_id: str | None = None) -> KnowledgeItem:
        if not is_human_principal(approver, agent_run_id):
            raise KnowledgeError("FORBIDDEN", "knowledge items are approved by a human principal, never an agent")
        with self._tx(tenant_id) as conn:
            it = self._lock_item(conn, tenant_id, item_id)
            if it.status in TERMINAL:
                raise KnowledgeError("ILLEGAL_TRANSITION", f"item {item_id} is {it.status}")
            if version is not None and version != it.current_version:
                raise KnowledgeError("CONFLICT", f"only the current version ({it.current_version}) can be approved")
            rows = self._q(conn, f"""UPDATE knowledge.items SET status = 'approved', approved_version = current_version,
                approved_by = %s, approved_at = now(), updated_at = now() WHERE tenant_id = %s AND item_id = %s
                RETURNING {_ITEM_COLS}""", (approver, tenant_id, item_id))
        return _to_item(rows[0])

    def _terminal(self, tenant_id: str, item_id: str, status: str, conn: Connection[Any]) -> KnowledgeItem:
        it = self._lock_item(conn, tenant_id, item_id)
        if it.status in TERMINAL:
            raise KnowledgeError("ILLEGAL_TRANSITION", f"item {item_id} is already {it.status}")
        rows = self._q(conn, f"""UPDATE knowledge.items SET status = %s, updated_at = now()
            WHERE tenant_id = %s AND item_id = %s RETURNING {_ITEM_COLS}""", (status, tenant_id, item_id))
        return _to_item(rows[0])

    def supersede(self, tenant_id: str, item_id: str, by: str, *, superseded_by: str | None = None) -> KnowledgeItem:
        with self._tx(tenant_id) as conn:
            if superseded_by is not None:
                ok = self._q(conn, "SELECT 1 FROM knowledge.items WHERE tenant_id = %s AND item_id = %s",
                             (tenant_id, superseded_by))
                if not ok:
                    raise KnowledgeError("NOT_FOUND", f"knowledge item {superseded_by} not found")
            out = self._terminal(tenant_id, item_id, "superseded", conn)
            if superseded_by is not None:
                self._q(conn, """INSERT INTO knowledge.relations (tenant_id, from_ref, to_ref, relation, created_by)
                    VALUES (%s, %s, %s, 'supersedes', %s) ON CONFLICT DO NOTHING""",
                        (tenant_id, item_ref(superseded_by), item_ref(item_id), by))
        return out

    def retire(self, tenant_id: str, item_id: str, by: str) -> KnowledgeItem:
        with self._tx(tenant_id) as conn:
            return self._terminal(tenant_id, item_id, "retired", conn)

    def get(self, tenant_id: str, item_id: str) -> KnowledgeItem | None:
        rows = self._read(tenant_id, f"SELECT {_ITEM_COLS} FROM knowledge.items WHERE tenant_id = %s AND item_id = %s",
                          (tenant_id, item_id))
        return _to_item(rows[0]) if rows else None

    def get_version(self, tenant_id: str, item_id: str, version: int | None = None) -> ItemVersion | None:
        rows = self._read(tenant_id, f"""SELECT {', '.join('v.' + c.strip() for c in _VER_COLS.split(','))}
            FROM knowledge.item_versions v JOIN knowledge.items i ON i.tenant_id = v.tenant_id AND i.item_id = v.item_id
            WHERE v.tenant_id = %s AND v.item_id = %s AND v.version = COALESCE(%s, i.current_version)""",
                          (tenant_id, item_id, version))
        return _to_version(rows[0]) if rows else None

    def history(self, tenant_id: str, item_id: str) -> list[ItemVersion]:
        rows = self._read(tenant_id, f"SELECT {_VER_COLS} FROM knowledge.item_versions WHERE tenant_id = %s "
                                     "AND item_id = %s ORDER BY version", (tenant_id, item_id))
        return [_to_version(r) for r in rows]

    def list_items(self, tenant_id: str, f: ItemFilter | None = None) -> list[KnowledgeItem]:
        f = f or ItemFilter()
        where = ["tenant_id = %(tenant)s"]
        p: dict[str, Any] = {"tenant": tenant_id, "limit": f.limit}
        if f.project_id is not None:
            where.append("(project_id = %(project)s" + (" OR project_id IS NULL)" if f.include_organization else ")"))
            p["project"] = f.project_id
        if f.kb is not None:
            where.append("kb = %(kb)s")
            p["kb"] = f.kb.value
        if f.sdlc_domains is not None:
            where.append("sdlc_domain = ANY(%(domains)s::text[])")
            p["domains"] = [d.value for d in f.sdlc_domains]
        if f.item_type is not None:
            where.append("item_type = %(type)s")
            p["type"] = f.item_type.value
        if f.statuses is not None:
            where.append("status = ANY(%(statuses)s::text[])")
            p["statuses"] = list(f.statuses)
        rows = self._read(tenant_id, f"SELECT {_ITEM_COLS} FROM knowledge.items WHERE {' AND '.join(where)} "
                                     "ORDER BY updated_at DESC, item_id DESC LIMIT %(limit)s", p)
        return [_to_item(r) for r in rows]

    # --- relations ---------------------------------------------------------------------------------------------
    def add_relation(self, tenant_id: str, from_ref: str, to_ref: str, relation: str, by: str) -> Relation:
        _check_relation(from_ref, to_ref, relation)
        with self._tx(tenant_id) as conn:
            self._q(conn, """INSERT INTO knowledge.relations (tenant_id, from_ref, to_ref, relation, created_by)
                VALUES (%s, %s, %s, %s, %s) ON CONFLICT DO NOTHING""", (tenant_id, from_ref, to_ref, relation, by))
            rows = self._q(conn, """SELECT * FROM knowledge.relations WHERE tenant_id = %s AND from_ref = %s
                AND to_ref = %s AND relation = %s""", (tenant_id, from_ref, to_ref, relation))
        return _to_relation(rows[0])

    def remove_relation(self, tenant_id: str, from_ref: str, to_ref: str, relation: str) -> bool:
        rows = self._read(tenant_id, """DELETE FROM knowledge.relations WHERE tenant_id = %s AND from_ref = %s
            AND to_ref = %s AND relation = %s RETURNING from_ref""", (tenant_id, from_ref, to_ref, relation))
        return bool(rows)

    def relations(self, tenant_id: str, ref: str | None = None, relation: str | None = None,
                  direction: Direction = "both") -> list[Relation]:
        where = ["tenant_id = %(tenant)s"]
        p: dict[str, Any] = {"tenant": tenant_id}
        if ref is not None:
            p["ref"] = ref
            where.append({"out": "from_ref = %(ref)s", "in": "to_ref = %(ref)s",
                          "both": "(from_ref = %(ref)s OR to_ref = %(ref)s)"}[direction])
        if relation is not None:
            where.append("relation = %(rel)s")
            p["rel"] = relation
        rows = self._read(tenant_id, f"SELECT * FROM knowledge.relations WHERE {' AND '.join(where)} "
                                     "ORDER BY from_ref, relation, to_ref LIMIT 2000", p)
        return [_to_relation(r) for r in rows]

    def traverse(self, tenant_id: str, ref: str, relations: Sequence[str] | None = None, direction: Direction = "out",
                 depth: int = 2) -> list[RelationHit]:
        depth = max(0, min(int(depth), MAX_TRAVERSE_DEPTH))
        if depth < 1:
            return []
        out_step = "SELECT r.from_ref AS src, r.to_ref AS dst FROM rels r"
        in_step = "SELECT r.to_ref AS src, r.from_ref AS dst FROM rels r"
        step = {"out": out_step, "in": in_step, "both": f"{out_step} UNION ALL {in_step}"}[direction]
        q = f"""
            WITH RECURSIVE
            rels AS (SELECT from_ref, to_ref FROM knowledge.relations
                     WHERE tenant_id = %(tenant)s AND relation = ANY(%(rels)s::text[])),
            step AS ({step}),
            walk(ref, depth) AS (
              SELECT %(start)s::text, 0
              UNION
              SELECT s.dst, w.depth + 1 FROM walk w JOIN step s ON s.src = w.ref WHERE w.depth < %(depth)s)
            SELECT ref, min(depth) AS depth FROM walk WHERE ref <> %(start)s GROUP BY ref"""
        rows = self._read(tenant_id, q, {"tenant": tenant_id, "rels": _rels(relations), "start": ref, "depth": depth})
        return sorted((RelationHit(ref=r["ref"], depth=int(r["depth"])) for r in rows), key=lambda h: (h.depth, h.ref))


__all__ = [
    "RELATION_TYPES",
    "Classification",
    "Direction",
    "InMemoryItemStore",
    "ItemFilter",
    "ItemStatus",
    "ItemVersion",
    "KnowledgeError",
    "KnowledgeItem",
    "KnowledgeItemStore",
    "NewItem",
    "NewVersion",
    "PgItemStore",
    "PgStore",
    "Relation",
    "RelationHit",
    "canonical_hash",
    "is_human_principal",
    "item_ref",
]
