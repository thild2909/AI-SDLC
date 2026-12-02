"""Role × SDLC-domain least-privilege access (docs/modules/knowledge.md; knowledge.role_domain_access, migration 0050).

Resolution for (tenant, role): if the tenant has ANY row for the role, the tenant rows replace the platform default for
that role entirely; otherwise the `global_msn` rows (the seeded default matrix, mirrored by
`domains.DEFAULT_ROLE_ACCESS`) apply. `write` implies `read`. An unknown role reads nothing (fail closed).

Because "no tenant rows" means "use the default", an override cannot express "this role reads nothing" — setting an
empty override resets the role to the platform default (documented limitation; a `deny` marker would need a schema
change).
"""
from __future__ import annotations

import threading
import time
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any, Literal, Protocol

from psycopg_pool import ConnectionPool

from .domains import DEFAULT_ROLE_ACCESS, SdlcDomain
from .items import KnowledgeError, PgStore

GLOBAL_TENANT = "global_msn"
AccessSource = Literal["tenant", "default", "none"]


@dataclass(frozen=True)
class RoleAccess:
    role: str
    reads: frozenset[SdlcDomain]   # includes writable domains (write implies read)
    writes: frozenset[SdlcDomain]
    source: AccessSource

    def to_dict(self) -> dict[str, Any]:
        return {"role": self.role, "reads": sorted(d.value for d in self.reads),
                "writes": sorted(d.value for d in self.writes), "source": self.source}


def _role(role: Any) -> str:
    r = str(getattr(role, "value", role) or "").strip()
    if not r:
        raise KnowledgeError("INVALID", "role is required")
    return r


def _domains(values: Iterable[str | SdlcDomain]) -> frozenset[SdlcDomain]:
    try:
        return frozenset(SdlcDomain(v) for v in values)
    except ValueError as exc:
        raise KnowledgeError("INVALID", f"unknown SDLC domain: {exc}") from None


def default_access(role: str) -> RoleAccess:
    if role not in DEFAULT_ROLE_ACCESS:
        return RoleAccess(role, frozenset(), frozenset(), "none")
    r, w = DEFAULT_ROLE_ACCESS[role]
    return RoleAccess(role, r | w, w, "default")


class RoleDomainAccess(Protocol):
    def access(self, tenant_id: str, role: Any) -> RoleAccess: ...

    def readable(self, tenant_id: str, role: Any) -> frozenset[SdlcDomain]: ...

    def writable(self, tenant_id: str, role: Any) -> frozenset[SdlcDomain]: ...

    def set_role_access(self, tenant_id: str, role: Any, reads: Iterable[str | SdlcDomain],
                        writes: Iterable[str | SdlcDomain], by: str) -> RoleAccess: ...

    def reset_role_access(self, tenant_id: str, role: Any) -> RoleAccess: ...


class InMemoryRoleDomainAccess:
    """DEFAULT_ROLE_ACCESS + per-tenant overrides held in memory (tests / offline dev)."""

    def __init__(self) -> None:
        self._overrides: dict[tuple[str, str], tuple[frozenset[SdlcDomain], frozenset[SdlcDomain]]] = {}
        self._lock = threading.Lock()

    def access(self, tenant_id: str, role: Any) -> RoleAccess:
        r = _role(role)
        o = self._overrides.get((tenant_id, r))
        if o is None:
            return default_access(r)
        return RoleAccess(r, o[0] | o[1], o[1], "tenant")

    def readable(self, tenant_id: str, role: Any) -> frozenset[SdlcDomain]:
        return self.access(tenant_id, role).reads

    def writable(self, tenant_id: str, role: Any) -> frozenset[SdlcDomain]:
        return self.access(tenant_id, role).writes

    def set_role_access(self, tenant_id: str, role: Any, reads: Iterable[str | SdlcDomain],
                        writes: Iterable[str | SdlcDomain], by: str) -> RoleAccess:
        r, rd, wr = _role(role), _domains(reads), _domains(writes)
        if tenant_id == GLOBAL_TENANT:
            raise KnowledgeError("FORBIDDEN", "the platform default matrix is not editable through the API")
        with self._lock:
            if not rd and not wr:
                self._overrides.pop((tenant_id, r), None)
            else:
                self._overrides[(tenant_id, r)] = (rd | wr, wr)
        return self.access(tenant_id, r)

    def reset_role_access(self, tenant_id: str, role: Any) -> RoleAccess:
        with self._lock:
            self._overrides.pop((tenant_id, _role(role)), None)
        return self.access(tenant_id, role)


class PgRoleDomainAccess(PgStore):
    """Reads knowledge.role_domain_access under RLS (tenant rows + `global_msn` rows are visible), with a small TTL
    cache per (tenant, role). Writes replace the tenant's rows for the role in one transaction."""

    def __init__(self, pool: ConnectionPool | None = None, *, ttl_s: float = 30.0,
                 clock: Any = time.monotonic) -> None:
        super().__init__(pool)
        self._ttl = ttl_s
        self._clock = clock
        self._cache: dict[tuple[str, str], tuple[float, RoleAccess]] = {}
        self._lock = threading.Lock()

    def invalidate(self, tenant_id: str | None = None) -> None:
        with self._lock:
            if tenant_id is None:
                self._cache.clear()
            else:
                for k in [k for k in self._cache if k[0] == tenant_id]:
                    del self._cache[k]

    def _load(self, tenant_id: str, role: str) -> RoleAccess:
        rows = self._read(tenant_id, """SELECT tenant_id, domain_id, access FROM knowledge.role_domain_access
            WHERE role = %s AND tenant_id IN (%s, %s)""", (role, tenant_id, GLOBAL_TENANT))
        own = [r for r in rows if r["tenant_id"] == tenant_id]
        use = own if own else [r for r in rows if r["tenant_id"] == GLOBAL_TENANT]
        if not use:
            return RoleAccess(role, frozenset(), frozenset(), "none")
        reads = frozenset(SdlcDomain(r["domain_id"]) for r in use)
        writes = frozenset(SdlcDomain(r["domain_id"]) for r in use if r["access"] == "write")
        return RoleAccess(role, reads, writes, "tenant" if own else "default")

    def access(self, tenant_id: str, role: Any) -> RoleAccess:
        r = _role(role)
        now = self._clock()
        with self._lock:
            hit = self._cache.get((tenant_id, r))
            if hit is not None and hit[0] > now:
                return hit[1]
        acc = self._load(tenant_id, r)
        with self._lock:
            self._cache[(tenant_id, r)] = (now + self._ttl, acc)
        return acc

    def readable(self, tenant_id: str, role: Any) -> frozenset[SdlcDomain]:
        return self.access(tenant_id, role).reads

    def writable(self, tenant_id: str, role: Any) -> frozenset[SdlcDomain]:
        return self.access(tenant_id, role).writes

    def set_role_access(self, tenant_id: str, role: Any, reads: Iterable[str | SdlcDomain],
                        writes: Iterable[str | SdlcDomain], by: str) -> RoleAccess:
        import re

        r, rd, wr = _role(role), _domains(reads), _domains(writes)
        if tenant_id == GLOBAL_TENANT:
            raise KnowledgeError("FORBIDDEN", "the platform default matrix is not editable through the API")
        if not re.fullmatch(r"[a-z][a-z_]*", r):
            raise KnowledgeError("INVALID", f"invalid role '{r}'")
        with self._tx(tenant_id) as conn:
            self._q(conn, "DELETE FROM knowledge.role_domain_access WHERE tenant_id = %s AND role = %s",
                    (tenant_id, r))
            for d in sorted(rd | wr):
                self._q(conn, """INSERT INTO knowledge.role_domain_access (tenant_id, role, domain_id, access,
                    updated_by) VALUES (%s, %s, %s, %s, %s)""",
                        (tenant_id, r, d.value, "write" if d in wr else "read", by))
        self.invalidate(tenant_id)
        return self.access(tenant_id, r)

    def reset_role_access(self, tenant_id: str, role: Any) -> RoleAccess:
        r = _role(role)
        self._read(tenant_id, "DELETE FROM knowledge.role_domain_access WHERE tenant_id = %s AND role = %s",
                   (tenant_id, r))
        self.invalidate(tenant_id)
        return self.access(tenant_id, r)


__all__ = ["GLOBAL_TENANT", "InMemoryRoleDomainAccess", "PgRoleDomainAccess", "RoleAccess", "RoleDomainAccess",
           "default_access"]
