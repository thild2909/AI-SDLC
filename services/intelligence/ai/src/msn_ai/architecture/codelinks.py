"""Component → code links (repo, paths, owners) for the nodes of generated diagrams.

Deterministic links come from the extractors (container dir, migration files of a table, .proto file of a service or
message). Owners come from CODEOWNERS (`CODEOWNERS`, `.github/CODEOWNERS`, `docs/CODEOWNERS`; last matching pattern
wins). When the code-intel / KG index of the repository exists (`msn_ai.knowledge.KnowledgeService.code_index`), the
links are enriched with indexed files (source `kg`); an absent or failing index only adds a warning.
"""
from __future__ import annotations

import logging
import re
from typing import Any

from .extractors.reader import RepoReader
from .model import CodeLink, Diagram

log = logging.getLogger(__name__)

CODEOWNERS_PATHS = ("CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS", ".gitlab/CODEOWNERS")
MAX_KG_PATHS = 25


def _pattern_re(pat: str) -> re.Pattern[str]:
    anchored = pat.startswith("/")
    p = pat.strip("/") if pat != "/" else ""
    dir_only = pat.endswith("/")
    out = ""
    i = 0
    while i < len(p):
        if p.startswith("**", i):
            out += ".*"
            i += 2
            if i < len(p) and p[i] == "/":
                i += 1
        elif p[i] == "*":
            out += "[^/]*"
            i += 1
        elif p[i] == "?":
            out += "[^/]"
            i += 1
        else:
            out += re.escape(p[i])
            i += 1
    prefix = "^" if anchored or "/" in p else r"^(?:.*/)?"
    suffix = "/.*$" if dir_only else "(?:/.*)?$"
    return re.compile(prefix + out + suffix)


class CodeOwners:
    def __init__(self, text: str | None) -> None:
        self.rules: list[tuple[re.Pattern[str], list[str]]] = []
        for line in (text or "").splitlines():
            s = line.split("#", 1)[0].strip()
            if not s:
                continue
            parts = s.split()
            if parts[0] == "*":
                self.rules.append((re.compile(r"^.*$"), parts[1:]))
            else:
                self.rules.append((_pattern_re(parts[0]), parts[1:]))

    @classmethod
    def load(cls, reader: RepoReader) -> CodeOwners:
        for p in CODEOWNERS_PATHS:
            t = reader.try_read(p)
            if t is not None:
                return cls(t)
        return cls(None)

    def owners(self, path: str) -> list[str]:
        found: list[str] = []
        for rx, owners in self.rules:  # last match wins
            if rx.match(path.strip("/")) or rx.match(path.strip("/") + "/x"):
                found = owners
        return list(found)


def extractor_links(diagrams: list[Diagram], repo: str, owners: CodeOwners) -> list[CodeLink]:
    links: dict[str, CodeLink] = {}
    for d in diagrams:
        for n in d.model.nodes:
            if n.id in links or "external" in n.tags:
                continue
            paths: list[str] = []
            if n.id.startswith("ctr:") and isinstance(n.attributes.get("path"), str):
                paths = [n.attributes["path"]]
            elif n.id.startswith("table:"):
                paths = [p for p in n.attributes.get("files") or [] if isinstance(p, str)]
            elif n.id.startswith(("svc:", "msg:", "enum:")) and isinstance(n.attributes.get("file"), str):
                paths = [n.attributes["file"]]
            if not paths:
                continue
            own = sorted({o for p in paths for o in owners.owners(p)})
            links[n.id] = CodeLink(component_key=n.id, repo=repo, paths=paths, owners=own, source="extractor")
    return list(links.values())


def kg_links(diagrams: list[Diagram], repo: str, knowledge: Any, tenant_id: str, owners: CodeOwners,
             warnings: list[str]) -> list[CodeLink]:
    """Enrich with the code-intel index of `repo` for `tenant_id` (if the repository was indexed)."""
    if knowledge is None:
        return []
    try:
        index = knowledge.code_index(tenant_id, repo)
    except Exception as exc:  # noqa: BLE001 - the KG is optional
        warnings.append(f"kg_unavailable: {exc}")
        return []
    if index is None:
        warnings.append(f"kg_not_indexed: repository {repo!r} has no code-intel index for this tenant; "
                        "component links come from the extractors only")
        return []
    try:
        files = sorted(f.path for f in index.result.files)
    except Exception as exc:  # noqa: BLE001
        warnings.append(f"kg_unavailable: {exc}")
        return []
    out: list[CodeLink] = []
    seen: set[str] = set()
    for d in diagrams:
        for n in d.model.nodes:
            if n.id in seen:
                continue
            paths: list[str] = []
            if n.id.startswith("ctr:") and isinstance(n.attributes.get("path"), str):
                pre = n.attributes["path"].rstrip("/") + "/"
                paths = [f for f in files if f.startswith(pre)][:MAX_KG_PATHS]
            elif n.id.startswith("svc:"):
                short = n.label
                hits = []
                for name in (f"{short}Servicer", f"{short}Server", short):
                    try:
                        hits += index.find_symbols(name)
                    except Exception as exc:  # noqa: BLE001 - one failing lookup never drops the others
                        log.debug("kg symbol lookup %s failed: %s", name, exc)
                paths = sorted({h.file for h in hits if not h.file.endswith(".proto")})[:MAX_KG_PATHS]
            if paths:
                seen.add(n.id)
                own = sorted({o for p in paths for o in owners.owners(p)})
                out.append(CodeLink(component_key=n.id, repo=repo, paths=paths, owners=own, source="kg"))
    return out
