"""Identity keys are COMPUTED BY CODE per node kind (docs/03 §13.1).

Agents and indexers submit observations with identity attributes; two observations of the same entity always normalise
to the same key, so the repository upserts instead of creating duplicates.
"""
from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

from .vocabulary import NodeKind


class IdentityError(ValueError):
    """Missing / invalid identity attribute (maps to ErrorCode BAD_INPUT)."""


def _req(attrs: Mapping[str, Any], field: str, kind: str) -> str:
    v = attrs.get(field)
    if isinstance(v, bool) or not isinstance(v, (str, int, float)):
        raise IdentityError(f"{kind}: missing identity attribute '{field}'")
    s = str(v).strip()
    if not s:
        raise IdentityError(f"{kind}: empty identity attribute '{field}'")
    return s


def normalize_repo(repo: str) -> str:
    """`https://github.com/Acme/App.git` / `git@github.com:Acme/App.git` / `acme/app/` → `github.com/acme/app`."""
    r = repo.strip().lower().replace("\\", "/")
    r = re.sub(r"^[a-z+]+://", "", r)
    r = re.sub(r"^git@([^:]+):", r"\1/", r)
    r = re.sub(r"^[^@/]+@", "", r)
    r = re.sub(r"/+$", "", r)
    r = re.sub(r"\.git$", "", r)
    return re.sub(r"/{2,}", "/", r)


def normalize_repo_path(path: str) -> str:
    """Repository-relative POSIX path: no leading `./` or `/`, no trailing slash, `.` for root."""
    parts: list[str] = []
    for seg in path.strip().replace("\\", "/").split("/"):
        if not seg or seg == ".":
            continue
        if seg == "..":
            if parts:
                parts.pop()
            continue
        parts.append(seg)
    return "/".join(parts) if parts else "."


_PARAM_PATTERNS = (
    re.compile(r"^:[A-Za-z_]\w*\??$"),  # express :id
    re.compile(r"^\{[^}]+\}\??$"),  # openapi / fastapi / laravel / go 1.22 {id} {id?} {id:int} {path...}
    re.compile(r"^<[^>]+>$"),  # flask <int:id>
    re.compile(r"^\[[^\]]+\]$"),  # next.js [id]
    re.compile(r"^\*\w*$"),  # wildcard / gin *filepath
)


def normalize_http_path(path: str) -> str:
    """HTTP route path normalisation: parameters of every framework collapse to `{}`."""
    p = re.split(r"[?#]", path.strip(), maxsplit=1)[0]
    p = re.sub(r"/{2,}", "/", p.replace("\\", "/"))
    segs = ["{}" if any(rx.match(s) for rx in _PARAM_PATTERNS) else s for s in p.split("/") if s]
    return "/" + "/".join(segs)


_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ANY", "TRACE", "CONNECT"})


def normalize_method(method: str) -> str:
    m = method.strip().upper()
    if m in ("ALL", "*", "HANDLE", "HANDLEFUNC"):
        return "ANY"
    if m not in _METHODS:
        raise IdentityError(f"api_endpoint: unsupported HTTP method '{method}'")
    return m


def normalize_package_name(ecosystem: str, name: str) -> str:
    """Per-ecosystem package name normalisation (PEP 503 for PyPI, lowercase for npm/composer)."""
    eco = ecosystem.strip().lower()
    n = name.strip()
    if eco == "pypi":
        return re.sub(r"[-_.]+", "-", n.lower())
    if eco in ("composer", "npm"):
        return n.lower()
    return n


def normalize_version(version: str | None) -> str:
    if version is None:
        return "*"
    v = re.sub(r"^[=\s]+", "", version.strip())
    return v or "*"


def _slug(s: str) -> str:
    return re.sub(r"\s+", " ", s.strip().lower())


def compute_identity_key(kind: NodeKind | str, attrs: Mapping[str, Any]) -> str:
    """Canonical identity key of a node of `kind` from its identity attributes."""
    try:
        k = NodeKind(kind)
    except ValueError as exc:
        raise IdentityError(f"unknown node kind '{kind}'") from exc

    def r(f: str) -> str:
        return _req(attrs, f, k.value)

    match k:
        case NodeKind.REPOSITORY:
            return normalize_repo(r("repo"))
        case NodeKind.MODULE:
            return f"{normalize_repo(r('repo'))}:{normalize_repo_path(r('path'))}"
        case NodeKind.COMPONENT:
            return f"{normalize_repo(r('repo'))}#{_slug(r('name'))}"
        case NodeKind.SERVICE:
            return f"svc:{_slug(r('name'))}"
        case NodeKind.API_ENDPOINT:
            return f"svc:{_slug(r('service'))}|{normalize_method(r('method'))}|{normalize_http_path(r('path'))}"
        case NodeKind.DATASTORE:
            return f"ds:{_slug(r('engine'))}:{_slug(r('name'))}"
        case NodeKind.TABLE:
            schema = "public" if attrs.get("schema") is None else _req(attrs, "schema", k.value)
            return f"{_slug(r('datastore'))}|{_slug(schema)}.{_slug(r('name'))}"
        case NodeKind.DEPENDENCY:
            eco = r("ecosystem").lower()
            ver = attrs.get("version")
            return f"{eco}:{normalize_package_name(eco, r('name'))}@{normalize_version(None if ver is None else str(ver))}"
        case NodeKind.TECHNOLOGY:
            return f"tech:{_slug(r('name'))}"
        case NodeKind.ADR:
            ident = r("id")
            m = re.match(r"^(?:adr)?[-_ ]?0*(\d+)$", ident, re.IGNORECASE)
            return f"adr:{m.group(1) if m else _slug(ident)}"
        case NodeKind.REQUIREMENT:
            return f"req:{r('specId')}|{r('acId')}"
        case NodeKind.GLOSSARY_TERM:
            return f"term:{_slug(r('term'))}"
        case NodeKind.TEAM:
            return f"team:{_slug(r('name'))}"
        case NodeKind.ENVIRONMENT:
            return f"env:{_slug(r('name'))}"
        case NodeKind.SPEC:
            return f"spec:{r('specId')}@v{r('version')}"
        case NodeKind.CODE_CHANGE:
            return f"{normalize_repo(r('repo'))}@{r('sha').lower()}"
        case NodeKind.RELEASE:
            return f"{_slug(r('name'))}@{re.sub(r'^v(?=\d)', '', r('version'))}"
        case _:
            return f"{k.value}:{r('ref')}"


def dependency_prefix(ecosystem: str, name: str) -> str:
    """Identity prefix of every version of a package: `npm:express@`."""
    eco = ecosystem.strip().lower()
    return f"{eco}:{normalize_package_name(eco, name)}@"
