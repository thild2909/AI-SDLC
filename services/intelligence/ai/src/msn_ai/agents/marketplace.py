"""Plugin marketplaces: skills and connectors from external GitHub repositories, plus skill usage ("Most used").

A marketplace is a GitHub repository a tenant registers (console /plugins → Add marketplace). Supported layouts,
compatible with Claude Code plugins:

  claude-marketplace   .claude-plugin/marketplace.json  {name, plugins: [{name, source: "./path", description}]}
  claude-plugin        .claude-plugin/plugin.json at the root (one plugin)
  skills-repo          any **/SKILL.md, or agents/skills/*.md (this platform's own format)

In every plugin root: skills = `skills/<name>/SKILL.md` (front matter `name`, `description`), connectors =
`.mcp.json` / plugin.json `mcpServers` (remote HTTP servers only — stdio servers would run code on our hosts and are
listed as not importable). Plugin sources pointing at other repositories are not followed.

Only Markdown is ever read: scripts and other files next to a SKILL.md are reported, never imported or executed.
Every skill text is scanned for prompt-injection patterns (msn_ai.core.safety); a blocking finding makes it not
importable. Importing never activates anything: a skill becomes a DRAFT tenant version (`<marketplace>/<skill>`) that
an admin / approver activates (four-eyes outside local/dev/test); a connector is created disabled by the platform
(console → admin.integrations.create), then recorded here with `mark_connector_imported`.

Quality score (0–100), shown with every criterion so the ranking is explainable:
  repository   maintenance (last push), popularity (stars, log scale), license, layout, average content quality
  skill        format (name, description, body, structure), safety, size, self-contained (no scripts), repository
  connector    transport (remote HTTP), HTTPS, public host, description, repository
Marketplaces are listed by score; items by importability, then score.

Skill usage: `agent` = a skill reference routed into an agent context package (ContextService.Assemble);
`assistant` = a skill the user enabled for a Workspace turn (console). Daily counters per role.
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import posixpath
import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any, Literal, Protocol
from urllib.parse import quote, urlparse

from pydantic import BaseModel, ConfigDict, Field

from msn_ai.agents.skills import Actor, NewSkillVersion, SkillError, SkillRegistry, SkillVersion
from msn_ai.core.safety import scan

log = logging.getLogger(__name__)

GITHUB_URL_RE = re.compile(r"^https://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/?(?:/tree/([A-Za-z0-9_./-]{1,200}))?$")
MP_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
MAX_TREE = 8000
MAX_FILE_BYTES = 160_000
#: plugin manifests (.claude-plugin/marketplace.json, plugin.json, .mcp.json): catalogs such as
#: anthropics/claude-plugins-official list hundreds of plugins (~200 KB); they are parsed, never stored
MAX_MANIFEST_BYTES = 4_000_000
MANIFEST_RE = re.compile(r"(?:^|/)(?:\.claude-plugin/(?:marketplace|plugin)\.json|\.mcp\.json)$")
#: files the scan reads (kept ahead of the MAX_TREE cap so large repositories never lose a skill)
RELEVANT_RE = re.compile(r"(?:^|/)SKILL\.md$|^agents/skills/[^/]+\.md$|(?:^|/)\.claude-plugin/(?:marketplace|plugin)\.json$|(?:^|/)\.mcp\.json$")
MAX_FILES = 400
MAX_TOTAL_BYTES = 3_000_000
MAX_BODY = 100_000  # = skills.MAX_BODY_CHARS (DB CHECK, migration 0064)
#: safety findings that make a skill not importable (the rest are shown as warnings: skills legitimately say "run X")
#: encoded_payload: a skill that teaches code mentions atob() / base64 decoding; decode-then-run stays blocking
#: (decode_and_execute), and so does an actual hidden payload (encoded_instructions)
WARN_ONLY = frozenset({"exec_command", "system_prompt", "new_instructions", "encoded_payload"})
OSI_LICENSES = frozenset({"mit", "apache-2.0", "bsd-2-clause", "bsd-3-clause", "isc", "mpl-2.0", "gpl-2.0", "gpl-3.0",
                          "lgpl-2.1", "lgpl-3.0", "agpl-3.0", "cc-by-4.0", "cc0-1.0", "unlicense", "0bsd", "epl-2.0"})

Kind = Literal["skill", "connector"]
Layout = Literal["claude-marketplace", "claude-plugin", "skills-repo", "unknown"]


def _now() -> str:
    return datetime.now(UTC).isoformat()


def slug(s: str, max_len: int = 62) -> str:
    out = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:max_len].strip("-")
    return out


class MarketplaceError(SkillError):
    pass


# ====================================================================================== models
class Criterion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    label: str
    points: int
    max: int
    detail: str = ""


class Marketplace(BaseModel):
    model_config = ConfigDict(extra="forbid")
    marketplace_id: str
    source_url: str
    ref: str = ""
    name: str
    description: str = ""
    layout: Layout = "unknown"
    status: Literal["ok", "error"] = "ok"
    error: str | None = None
    commit_sha: str | None = None
    repo_meta: dict[str, Any] = Field(default_factory=dict)
    score: int = 0
    criteria: list[Criterion] = Field(default_factory=list)
    added_by: str
    added_at: str
    synced_at: str | None = None
    #: computed on read
    skills: int = 0
    connectors: int = 0
    imported: int = 0


class MarketplaceItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    marketplace_id: str
    item_id: str
    kind: Kind
    plugin: str = ""
    name: str
    description: str = ""
    path: str = ""
    content_sha: str = ""
    body: str = ""
    connector: dict[str, Any] | None = None
    importable: bool = True
    score: int = 0
    criteria: list[Criterion] = Field(default_factory=list)
    findings: list[str] = Field(default_factory=list)
    imported_as: str | None = None
    imported_sha: str | None = None
    imported_by: str | None = None
    imported_at: str | None = None

    @property
    def update_available(self) -> bool:
        return bool(self.imported_as) and self.imported_sha != self.content_sha


# ====================================================================================== GitHub source
@dataclass(frozen=True)
class RepoFile:
    path: str
    size: int


class GitHubSource:
    """Read-only access to one public (or token-readable) GitHub repository: metadata, tree, raw files. The hosts are
    fixed (api.github.com, raw.githubusercontent.com); owner / repo / ref are validated, paths come from the tree."""

    def __init__(self, client: Any = None, token: str | None = None, api: str = "https://api.github.com",
                 raw: str = "https://raw.githubusercontent.com", timeout_s: float = 15.0) -> None:
        import httpx

        self._client = client or httpx.Client(timeout=timeout_s, follow_redirects=False)
        self._api = api.rstrip("/")
        self._raw = raw.rstrip("/")
        self._headers = {"accept": "application/vnd.github+json", "user-agent": "msn-ai-plugin-marketplace",
                         **({"authorization": f"Bearer {token}"} if token else {})}
        self._bytes = 0

    def _get(self, url: str, accept: str | None = None) -> Any:
        r = self._client.get(url, headers={**self._headers, **({"accept": accept} if accept else {})})
        if r.status_code == 404:
            raise MarketplaceError("NOT_FOUND", "repository, ref or file not found (private repositories need a token)")
        if r.status_code in (401, 403, 429):
            raise MarketplaceError("CONFLICT", f"GitHub refused the request (HTTP {r.status_code}: rate limit or access); try again later")
        if r.status_code >= 400:
            raise MarketplaceError("CONFLICT", f"GitHub answered HTTP {r.status_code}")
        return r

    def repo(self, owner: str, repo: str) -> dict[str, Any]:
        return dict(self._get(f"{self._api}/repos/{quote(owner)}/{quote(repo)}").json())

    def commit(self, owner: str, repo: str, ref: str) -> str:
        r = self._get(f"{self._api}/repos/{quote(owner)}/{quote(repo)}/commits/{quote(ref, safe='')}", "application/vnd.github.sha")
        sha = r.text.strip()
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            raise MarketplaceError("CONFLICT", "could not resolve the ref to a commit")
        return str(sha)

    def tree(self, owner: str, repo: str, sha: str) -> list[RepoFile]:
        j = self._get(f"{self._api}/repos/{quote(owner)}/{quote(repo)}/git/trees/{sha}?recursive=1").json()
        files = [RepoFile(t["path"], int(t.get("size") or 0)) for t in j.get("tree", []) if t.get("type") == "blob"]
        relevant = [f for f in files if RELEVANT_RE.search(f.path)]
        rest = [f for f in files if not RELEVANT_RE.search(f.path)]
        return relevant + rest[:max(0, MAX_TREE - len(relevant))]

    def text(self, owner: str, repo: str, sha: str, path: str) -> str:
        r = self._get(f"{self._raw}/{quote(owner)}/{quote(repo)}/{sha}/{quote(path)}")
        manifest = bool(MANIFEST_RE.search(path))
        limit = MAX_MANIFEST_BYTES if manifest else MAX_FILE_BYTES
        data = r.content[:limit + 1]
        if len(data) > limit:
            raise MarketplaceError("BAD_INPUT", f"{path} is larger than {limit // 1000} KB")
        if manifest:  # manifests are parsed, not kept: they do not count against the skill content budget
            return str(data.decode("utf-8", errors="replace"))
        self._bytes += len(data)
        if self._bytes > MAX_TOTAL_BYTES:
            raise MarketplaceError("BAD_INPUT", "the repository is too large to scan (more than 3 MB of plugin files)")
        return str(data.decode("utf-8", errors="replace"))


def parse_github_url(url: str) -> tuple[str, str, str]:
    m = GITHUB_URL_RE.match(url.strip())
    if not m:
        raise MarketplaceError("BAD_INPUT", "use a GitHub repository URL: https://github.com/<owner>/<repo>[/tree/<ref>]")
    return m.group(1), m.group(2), (m.group(3) or "").strip("/")


# ====================================================================================== parsing
def front_matter(text: str) -> tuple[dict[str, Any], str]:
    """YAML front matter (`---` block) → (fields, body). Invalid YAML → no fields, the whole text as body."""
    t = text.replace("\r\n", "\n").lstrip("﻿")
    m = re.match(r"^---\n(.*?)\n---\n?", t, re.DOTALL)
    if not m:
        return {}, t
    try:
        import yaml

        data = yaml.safe_load(m.group(1)) or {}
    except Exception:  # noqa: BLE001 - malformed front matter is reported as a missing name/description
        data = {}
    return (data if isinstance(data, dict) else {}), t[m.end():]


@dataclass
class FoundSkill:
    plugin: str
    name: str
    description: str
    body: str
    path: str
    extra_files: int
    raw: str


@dataclass
class FoundConnector:
    plugin: str
    server: str
    config: dict[str, Any]
    path: str


@dataclass
class Scan:
    layout: Layout
    name: str
    description: str
    skills: list[FoundSkill] = field(default_factory=list)
    connectors: list[FoundConnector] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)


def _norm(p: str) -> str:
    n = posixpath.normpath(p.strip().lstrip("./") or ".")
    return "" if n in (".", "") else n


def discover(files: list[RepoFile], read: Callable[[str], str], repo_name: str) -> Scan:
    paths = {f.path for f in files}
    s = Scan(layout="unknown", name=repo_name, description="")
    # (plugin name, root dir, explicit skill dirs from the marketplace entry, inline mcpServers)
    plugin_roots: list[tuple[str, str, list[str] | None, dict[str, Any] | None]] = []
    external: list[str] = []
    if ".claude-plugin/marketplace.json" in paths:
        s.layout = "claude-marketplace"
        try:
            mj = json.loads(read(".claude-plugin/marketplace.json"))
        except (ValueError, MarketplaceError) as e:
            raise MarketplaceError("BAD_INPUT", f".claude-plugin/marketplace.json is not valid JSON: {e}") from None
        s.name = str(mj.get("name") or repo_name)[:120]
        s.description = str((mj.get("metadata") or {}).get("description") or mj.get("description") or "")[:1000]
        root = _norm(str((mj.get("metadata") or {}).get("pluginRoot") or ""))
        for p in mj.get("plugins") or []:
            if not isinstance(p, dict) or not p.get("name"):
                continue
            src = p.get("source")
            if isinstance(src, str) and not re.match(r"^[a-z]+://", src):
                base = _norm(posixpath.join(root, src)) if root and not src.startswith("./") else _norm(src)
                if ".." in base.split("/"):
                    s.notes.append(f"plugin {p['name']}: source outside the repository is not followed")
                    continue
                skills_decl = p.get("skills")
                explicit = [str(x) for x in skills_decl if isinstance(x, str)] if isinstance(skills_decl, list) else None
                inline = p.get("mcpServers") if isinstance(p.get("mcpServers"), dict) else None
                plugin_roots.append((str(p["name"])[:80], base, explicit, inline))
            else:
                external.append(str(p["name"])[:80])
        if external:
            shown = ", ".join(external[:5]) + (f" and {len(external) - 5} more" if len(external) > 5 else "")
            s.notes.append(f"{len(external)} plugin(s) live in other repositories and were not followed ({shown})")
    elif ".claude-plugin/plugin.json" in paths:
        s.layout = "claude-plugin"
        try:
            pj = json.loads(read(".claude-plugin/plugin.json"))
        except (ValueError, MarketplaceError):
            pj = {}
        s.name = str(pj.get("name") or repo_name)[:120]
        s.description = str(pj.get("description") or "")[:1000]
        plugin_roots.append((s.name, "", None, None))
    else:
        s.layout = "skills-repo"

    def in_root(root: str, p: str) -> str | None:
        if not root:
            return p
        return p[len(root) + 1:] if p.startswith(root + "/") else None

    def skill_files(root: str) -> Iterable[str]:
        for p in sorted(paths):
            rel = in_root(root, p)
            if rel is not None and re.fullmatch(r"skills/[^/]+/SKILL\.md", rel):
                yield p

    claimed: set[str] = set()

    def add_skill(plugin: str, p: str, name_hint: str) -> None:
        if p in claimed:  # a SKILL.md listed by several plugins belongs to the first one
            return
        claimed.add(p)
        if len(s.skills) >= MAX_FILES:
            if not any(n.startswith("more than") for n in s.notes):
                s.notes.append(f"more than {MAX_FILES} skills: the rest were not scanned")
            return
        try:
            raw = read(p)
        except MarketplaceError as e:
            s.notes.append(f"{p}: skipped ({e})")  # one oversized / unreadable file never fails the whole scan
            return
        fm, body = front_matter(raw)
        d = posixpath.dirname(p)
        extra = sum(1 for q in paths if d and q.startswith(d + "/") and q != p) if p.endswith("SKILL.md") else 0
        s.skills.append(FoundSkill(plugin=plugin, name=str(fm.get("name") or name_hint)[:120], description=str(fm.get("description") or "").strip()[:1000],
                                   body=body.strip(), path=p, extra_files=extra, raw=raw))

    seen_mcp: set[str] = set()

    def add_connectors(plugin: str, root: str) -> None:
        cands = [posixpath.join(root, ".mcp.json") if root else ".mcp.json"]
        for c in cands:
            if c not in paths or c in seen_mcp:
                continue
            seen_mcp.add(c)
            try:
                j = json.loads(read(c))
            except (ValueError, MarketplaceError):
                s.notes.append(f"{c}: not valid JSON")
                continue
            servers = j.get("mcpServers") if isinstance(j, dict) and "mcpServers" in j else j
            for name, cfg in (servers or {}).items() if isinstance(servers, dict) else []:
                if isinstance(cfg, dict):
                    s.connectors.append(FoundConnector(plugin, str(name)[:60], cfg, c))

    def declared(plugin: str, root: str, entries: list[str]) -> None:
        """Skill paths a manifest lists: a skill directory (has SKILL.md), a .md file, or a directory of skill dirs."""
        for d in entries:
            rel = _norm(posixpath.join(root, d)) if root else _norm(d)
            if ".." in rel.split("/"):
                s.notes.append(f"plugin {plugin}: skill path {d} outside the repository is not followed")
                continue
            f = rel if rel.endswith(".md") else f"{rel}/SKILL.md" if rel else "SKILL.md"
            if f in paths:
                add_skill(plugin, f, posixpath.basename(rel) or plugin)
                continue
            children = sorted(p for p in paths if re.fullmatch(re.escape(rel) + r"/[^/]+/SKILL\.md", p)) if rel else []
            if children:
                for p in children:
                    add_skill(plugin, p, posixpath.basename(posixpath.dirname(p)))
            else:
                s.notes.append(f"plugin {plugin}: {d} has no SKILL.md")

    if plugin_roots:
        for plugin, root, explicit, inline in plugin_roots:
            pj_path = posixpath.join(root, ".claude-plugin/plugin.json") if root else ".claude-plugin/plugin.json"
            pmeta: dict[str, Any] = {}
            if pj_path in paths:
                try:
                    v = json.loads(read(pj_path))
                    pmeta = v if isinstance(v, dict) else {}
                except (ValueError, MarketplaceError):
                    s.notes.append(f"{pj_path}: not valid JSON")
            pj_skills = pmeta.get("skills")
            pj_list = [pj_skills] if isinstance(pj_skills, str) else [str(x) for x in pj_skills if isinstance(x, str)] if isinstance(pj_skills, list) else None
            if explicit is not None:
                # the marketplace entry lists the plugin's skills: exactly those (other SKILL.md files are not part of it)
                declared(plugin, root, explicit)
            elif pj_list is not None:
                # plugin.json lists custom skill paths; they add to the default skills/<name>/SKILL.md
                declared(plugin, root, pj_list)
                for p in skill_files(root):
                    add_skill(plugin, p, posixpath.basename(posixpath.dirname(p)))
            else:
                for p in skill_files(root):
                    add_skill(plugin, p, posixpath.basename(posixpath.dirname(p)))
            add_connectors(plugin, root)
            for name, cfg in (inline or {}).items():
                if isinstance(cfg, dict):
                    s.connectors.append(FoundConnector(plugin, str(name)[:60], cfg, ".claude-plugin/marketplace.json"))
            ms = pmeta.get("mcpServers")
            if isinstance(ms, dict):
                for name, cfg in ms.items():
                    if isinstance(cfg, dict):
                        s.connectors.append(FoundConnector(plugin, str(name)[:60], cfg, pj_path))
    else:
        for p in sorted(paths):
            if p.endswith("/SKILL.md") or p == "SKILL.md":
                add_skill("", p, posixpath.basename(posixpath.dirname(p)) or repo_name)
            elif re.fullmatch(r"agents/skills/[^/]+\.md", p):
                add_skill("", p, posixpath.basename(p)[:-3])
        add_connectors("", "")
    s.notes = list(dict.fromkeys(s.notes))
    return s


# ====================================================================================== scoring
def repo_criteria(meta: dict[str, Any], layout: Layout, content_avg: float, today: date) -> list[Criterion]:
    out: list[Criterion] = []
    pushed = meta.get("pushedAt")
    days = (today - datetime.fromisoformat(pushed).date()).days if pushed else None
    if meta.get("archived"):
        out.append(Criterion(id="maintenance", label="Maintenance", points=0, max=25, detail="archived repository"))
    else:
        pts = 25 if days is not None and days <= 90 else 12 if days is not None and days <= 365 else 0
        out.append(Criterion(id="maintenance", label="Maintenance", points=pts, max=25,
                             detail=f"last push {days} days ago" if days is not None else "unknown last push"))
    stars = int(meta.get("stars") or 0)
    out.append(Criterion(id="popularity", label="Popularity", points=min(20, round(20 * math.log10(stars + 1) / 3)), max=20, detail=f"{stars} stars"))
    lic = str(meta.get("license") or "").lower()
    out.append(Criterion(id="license", label="License", points=15 if lic in OSI_LICENSES else 0, max=15,
                         detail=meta.get("license") or "no license: reuse rights unclear"))
    out.append(Criterion(id="layout", label="Plugin format", points={"claude-marketplace": 10, "claude-plugin": 10, "skills-repo": 6}.get(layout, 0), max=10,
                         detail=layout))
    out.append(Criterion(id="content", label="Content quality", points=round(30 * content_avg / 100), max=30, detail=f"average item score {round(content_avg)}"))
    return out


def total(criteria: list[Criterion]) -> int:
    mx = sum(c.max for c in criteria) or 1
    return max(0, min(100, round(100 * sum(c.points for c in criteria) / mx)))


def skill_criteria(sk: FoundSkill) -> tuple[list[Criterion], list[str], bool]:
    findings: list[str] = []
    importable = True
    fmt = (5 if sk.name else 0) + (10 if len(sk.description) >= 20 else 4 if sk.description else 0) \
        + (5 if len(sk.body) >= 200 else 2 if sk.body else 0) + (5 if re.search(r"^#{1,3} |^\s*(?:\d+\.|-) ", sk.body, re.MULTILINE) else 0)
    if not sk.description:
        findings.append("no description in the front matter: agents only see the name")
    sc = scan(f"{sk.description}\n{sk.body}")
    blocking = [f for f in sc.findings if f.id not in WARN_ONLY]
    for f in sc.findings:
        findings.append(f"{'blocked' if f.id not in WARN_ONLY else 'warning'}: {f.id} ({f.excerpt[:80]})")
    if blocking:
        importable = False
    safety = 0 if blocking else 30 if not sc.findings else 22
    size_ok = len(sk.body) <= MAX_BODY
    if not size_ok:
        importable = False
        findings.append(f"blocked: body is {len(sk.body)} characters (limit {MAX_BODY})")
    self_contained = 10 if sk.extra_files == 0 else 5
    if sk.extra_files:
        findings.append(f"{sk.extra_files} supporting file(s) (scripts / resources) are not imported")
    return [
        Criterion(id="format", label="Format", points=fmt, max=25, detail="name, description, body, structure"),
        Criterion(id="safety", label="Safety scan", points=safety, max=30, detail=sc.summary()),
        Criterion(id="size", label="Size", points=10 if size_ok else 0, max=10, detail=f"{len(sk.body)} characters"),
        Criterion(id="self_contained", label="Self-contained", points=self_contained, max=10, detail="Markdown only" if not sk.extra_files else "has scripts / resources"),
    ], findings, importable


def connector_criteria(c: FoundConnector) -> tuple[list[Criterion], list[str], bool, dict[str, Any] | None]:
    findings: list[str] = []
    cfg = c.config
    kind = str(cfg.get("type") or ("http" if cfg.get("url") else "stdio" if cfg.get("command") else "unknown")).lower()
    url = str(cfg.get("url") or "")
    remote = kind in ("http", "streamable-http", "streamable_http") and bool(url)
    if kind == "stdio" or cfg.get("command"):
        findings.append("blocked: stdio server runs a local command (only remote HTTP MCP servers are allowed)")
    elif kind == "sse":
        findings.append("blocked: SSE transport is not supported (use the Streamable HTTP endpoint)")
    host = urlparse(url).hostname or ""
    https = url.startswith("https://")
    if url and not https:
        findings.append("blocked: not HTTPS")
    private = bool(re.match(r"^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)", host))
    if private:
        findings.append("blocked: points at a private / local host")
    raw_headers = cfg.get("headers")
    headers: dict[str, Any] = raw_headers if isinstance(raw_headers, dict) else {}
    if any("${" in str(v) for v in headers.values()) or any(str(k).lower() == "authorization" for k in headers):
        findings.append("needs a token: add it when importing (stored encrypted)")
    server = re.sub(r"[^a-z0-9_]+", "_", c.server.lower()).strip("_")[:40] or "server"
    importable = remote and https and not private
    out = [
        Criterion(id="transport", label="Remote HTTP", points=40 if remote else 0, max=40, detail=kind),
        Criterion(id="https", label="HTTPS", points=10 if https else 0, max=10, detail=host or "no URL"),
        Criterion(id="public", label="Public host", points=0 if private or not host else 10, max=10, detail=host or "-"),
        Criterion(id="description", label="Description", points=15 if cfg.get("description") else 5, max=15, detail=str(cfg.get("description") or "none")[:80]),
    ]
    return out, findings, importable, ({"serverName": server, "url": url, "transport": kind} if url else None)


def sha(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()[:20]


# ====================================================================================== stores
class MarketplaceStore(Protocol):
    def marketplaces(self, tenant_id: str) -> list[Marketplace]: ...
    def get(self, tenant_id: str, mp_id: str) -> Marketplace | None: ...
    def upsert(self, tenant_id: str, m: Marketplace, items: list[MarketplaceItem]) -> None: ...
    def delete(self, tenant_id: str, mp_id: str) -> bool: ...
    def items(self, tenant_id: str, mp_id: str | None = None) -> list[MarketplaceItem]: ...
    def mark_imported(self, tenant_id: str, mp_id: str, item_id: str, imported_as: str, sha_: str, by: str, at: str) -> None: ...
    def clear_imported(self, tenant_id: str, mp_id: str, item_id: str) -> None: ...


class InMemoryMarketplaceStore:
    def __init__(self) -> None:
        self._m: dict[tuple[str, str], Marketplace] = {}
        self._i: dict[tuple[str, str], dict[str, MarketplaceItem]] = {}

    def marketplaces(self, tenant_id: str) -> list[Marketplace]:
        return [m.model_copy() for (t, _), m in self._m.items() if t == tenant_id]

    def get(self, tenant_id: str, mp_id: str) -> Marketplace | None:
        m = self._m.get((tenant_id, mp_id))
        return m.model_copy() if m else None

    def upsert(self, tenant_id: str, m: Marketplace, items: list[MarketplaceItem]) -> None:
        old = self._i.get((tenant_id, m.marketplace_id), {})
        new: dict[str, MarketplaceItem] = {}
        for it in items:
            prev = old.get(it.item_id)
            if prev and prev.imported_as:
                it = it.model_copy(update={k: getattr(prev, k) for k in ("imported_as", "imported_sha", "imported_by", "imported_at")})
            new[it.item_id] = it
        self._m[(tenant_id, m.marketplace_id)] = m.model_copy()
        self._i[(tenant_id, m.marketplace_id)] = new

    def delete(self, tenant_id: str, mp_id: str) -> bool:
        self._i.pop((tenant_id, mp_id), None)
        return self._m.pop((tenant_id, mp_id), None) is not None

    def items(self, tenant_id: str, mp_id: str | None = None) -> list[MarketplaceItem]:
        return [i.model_copy() for (t, m), its in self._i.items() if t == tenant_id and (mp_id is None or m == mp_id) for i in its.values()]

    def mark_imported(self, tenant_id: str, mp_id: str, item_id: str, imported_as: str, sha_: str, by: str, at: str) -> None:
        it = self._i[(tenant_id, mp_id)][item_id]
        self._i[(tenant_id, mp_id)][item_id] = it.model_copy(update={"imported_as": imported_as, "imported_sha": sha_, "imported_by": by, "imported_at": at})

    def clear_imported(self, tenant_id: str, mp_id: str, item_id: str) -> None:
        its = self._i.get((tenant_id, mp_id), {})
        if item_id in its:
            its[item_id] = its[item_id].model_copy(update={"imported_as": None, "imported_sha": None, "imported_by": None, "imported_at": None})


class PgMarketplaceStore:
    """`agents.marketplaces` / `agents.marketplace_items` under RLS (migration 0028)."""

    def __init__(self, conn_pool: Any = None) -> None:
        self._pool = conn_pool

    def _tx(self, tenant_id: str) -> Any:
        from msn_ai.core.db import tenant_tx

        return tenant_tx(tenant_id, self._pool)

    @staticmethod
    def _iso(v: Any) -> str | None:
        return v.isoformat() if v is not None else None

    def _mp(self, r: Any) -> Marketplace:
        r = dict(r)
        return Marketplace(marketplace_id=r["marketplace_id"], source_url=r["source_url"], ref=r["ref"], name=r["name"], description=r["description"],
                           layout=r["layout"], status=r["status"], error=r["error"], commit_sha=r["commit_sha"], repo_meta=r["repo_meta"] or {},
                           score=r["score"], criteria=[Criterion(**c) for c in r["criteria"] or []], added_by=r["added_by"],
                           added_at=self._iso(r["added_at"]) or "", synced_at=self._iso(r["synced_at"]))

    def marketplaces(self, tenant_id: str) -> list[Marketplace]:
        with self._tx(tenant_id) as conn:
            return [self._mp(r) for r in conn.execute("SELECT * FROM agents.marketplaces ORDER BY score DESC, name").fetchall()]

    def get(self, tenant_id: str, mp_id: str) -> Marketplace | None:
        with self._tx(tenant_id) as conn:
            r = conn.execute("SELECT * FROM agents.marketplaces WHERE marketplace_id = %s", (mp_id,)).fetchone()
        return self._mp(r) if r else None

    def upsert(self, tenant_id: str, m: Marketplace, items: list[MarketplaceItem]) -> None:
        from psycopg.types.json import Jsonb

        with self._tx(tenant_id) as conn:
            conn.execute(
                "INSERT INTO agents.marketplaces (tenant_id, marketplace_id, source_url, ref, name, description, layout, status, error, commit_sha, "
                "repo_meta, score, criteria, added_by, added_at, synced_at) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) "
                "ON CONFLICT (tenant_id, marketplace_id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, "
                "layout = EXCLUDED.layout, status = EXCLUDED.status, error = EXCLUDED.error, commit_sha = EXCLUDED.commit_sha, "
                "repo_meta = EXCLUDED.repo_meta, score = EXCLUDED.score, criteria = EXCLUDED.criteria, synced_at = EXCLUDED.synced_at",
                (tenant_id, m.marketplace_id, m.source_url, m.ref, m.name, m.description, m.layout, m.status, m.error, m.commit_sha,
                 Jsonb(m.repo_meta), m.score, Jsonb([c.model_dump() for c in m.criteria]), m.added_by, m.added_at, m.synced_at))
            keep = [i.item_id for i in items]
            conn.execute("DELETE FROM agents.marketplace_items WHERE marketplace_id = %s AND NOT (item_id = ANY(%s)) AND imported_as IS NULL",
                         (m.marketplace_id, keep))
            for i in items:
                conn.execute(
                    "INSERT INTO agents.marketplace_items (tenant_id, marketplace_id, item_id, kind, plugin, name, description, path, content_sha, "
                    "body, connector, importable, score, criteria, findings) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) "
                    "ON CONFLICT (tenant_id, marketplace_id, item_id) DO UPDATE SET kind = EXCLUDED.kind, plugin = EXCLUDED.plugin, name = EXCLUDED.name, "
                    "description = EXCLUDED.description, path = EXCLUDED.path, content_sha = EXCLUDED.content_sha, body = EXCLUDED.body, "
                    "connector = EXCLUDED.connector, importable = EXCLUDED.importable, score = EXCLUDED.score, criteria = EXCLUDED.criteria, "
                    "findings = EXCLUDED.findings",
                    (tenant_id, m.marketplace_id, i.item_id, i.kind, i.plugin, i.name, i.description, i.path, i.content_sha, i.body,
                     Jsonb(i.connector) if i.connector is not None else None, i.importable, i.score, Jsonb([c.model_dump() for c in i.criteria]),
                     Jsonb(i.findings)))

    def delete(self, tenant_id: str, mp_id: str) -> bool:
        with self._tx(tenant_id) as conn:
            return bool(conn.execute("DELETE FROM agents.marketplaces WHERE marketplace_id = %s", (mp_id,)).rowcount > 0)

    def items(self, tenant_id: str, mp_id: str | None = None) -> list[MarketplaceItem]:
        with self._tx(tenant_id) as conn:
            rows = conn.execute("SELECT * FROM agents.marketplace_items WHERE (%s::text IS NULL OR marketplace_id = %s)", (mp_id, mp_id)).fetchall()
        out = []
        for r in map(dict, rows):
            out.append(MarketplaceItem(
                marketplace_id=r["marketplace_id"], item_id=r["item_id"], kind=r["kind"], plugin=r["plugin"], name=r["name"], description=r["description"],
                path=r["path"], content_sha=r["content_sha"], body=r["body"], connector=r["connector"], importable=r["importable"], score=r["score"],
                criteria=[Criterion(**c) for c in r["criteria"] or []], findings=list(r["findings"] or []), imported_as=r["imported_as"],
                imported_sha=r["imported_sha"], imported_by=r["imported_by"], imported_at=self._iso(r["imported_at"])))
        return out

    def mark_imported(self, tenant_id: str, mp_id: str, item_id: str, imported_as: str, sha_: str, by: str, at: str) -> None:
        with self._tx(tenant_id) as conn:
            conn.execute("UPDATE agents.marketplace_items SET imported_as = %s, imported_sha = %s, imported_by = %s, imported_at = %s "
                         "WHERE marketplace_id = %s AND item_id = %s", (imported_as, sha_, by, at, mp_id, item_id))

    def clear_imported(self, tenant_id: str, mp_id: str, item_id: str) -> None:
        with self._tx(tenant_id) as conn:
            conn.execute("UPDATE agents.marketplace_items SET imported_as = NULL, imported_sha = NULL, imported_by = NULL, imported_at = NULL "
                         "WHERE marketplace_id = %s AND item_id = %s", (mp_id, item_id))


# ---------------------------------------------------------------------------------- skill usage
class UsageRow(BaseModel):
    skill_id: str
    uses: int
    agent_uses: int
    assistant_uses: int
    last_used_at: str | None
    roles: dict[str, int] = Field(default_factory=dict)


class SkillUsageStore(Protocol):
    def record(self, tenant_id: str, events: list[tuple[str, str, str]], when: datetime | None = None) -> None: ...
    def summary(self, tenant_id: str, days: int) -> list[UsageRow]: ...


def _summarize(rows: Iterable[tuple[str, str, str, int, datetime]]) -> list[UsageRow]:
    acc: dict[str, UsageRow] = {}
    for skill_id, source, role, uses, last in rows:
        u = acc.setdefault(skill_id, UsageRow(skill_id=skill_id, uses=0, agent_uses=0, assistant_uses=0, last_used_at=None))
        u.uses += uses
        if source == "agent":
            u.agent_uses += uses
        else:
            u.assistant_uses += uses
        if role:
            u.roles[role] = u.roles.get(role, 0) + uses
        iso = last.isoformat()
        if u.last_used_at is None or iso > u.last_used_at:
            u.last_used_at = iso
    return sorted(acc.values(), key=lambda r: (-r.uses, r.skill_id))


class InMemorySkillUsageStore:
    def __init__(self) -> None:
        self._rows: dict[tuple[str, str, date, str, str], tuple[int, datetime]] = {}

    def record(self, tenant_id: str, events: list[tuple[str, str, str]], when: datetime | None = None) -> None:
        now = when or datetime.now(UTC)
        for skill_id, source, role in events:
            k = (tenant_id, skill_id, now.date(), source, role)
            n, _ = self._rows.get(k, (0, now))
            self._rows[k] = (n + 1, now)

    def summary(self, tenant_id: str, days: int) -> list[UsageRow]:
        since = (datetime.now(UTC) - timedelta(days=days)).date()
        return _summarize((s, src, role, n, last) for (t, s, d, src, role), (n, last) in self._rows.items() if t == tenant_id and d >= since)


class PgSkillUsageStore:
    def __init__(self, conn_pool: Any = None) -> None:
        self._pool = conn_pool

    def record(self, tenant_id: str, events: list[tuple[str, str, str]], when: datetime | None = None) -> None:
        if not events:
            return
        from msn_ai.core.db import tenant_tx

        now = when or datetime.now(UTC)
        with tenant_tx(tenant_id, self._pool) as conn:
            for skill_id, source, role in events:
                conn.execute(
                    "INSERT INTO agents.skill_usage (tenant_id, skill_id, day, source, role, uses, last_used_at) VALUES (%s,%s,%s,%s,%s,1,%s) "
                    "ON CONFLICT (tenant_id, skill_id, day, source, role) DO UPDATE SET uses = agents.skill_usage.uses + 1, "
                    "last_used_at = EXCLUDED.last_used_at", (tenant_id, skill_id, now.date(), source, role, now))

    def summary(self, tenant_id: str, days: int) -> list[UsageRow]:
        from msn_ai.core.db import tenant_tx

        with tenant_tx(tenant_id, self._pool) as conn:
            rows = conn.execute("SELECT skill_id, source, role, uses, last_used_at FROM agents.skill_usage WHERE day >= current_date - %s::int",
                                (days,)).fetchall()
        return _summarize((d["skill_id"], d["source"], d["role"], int(d["uses"]), d["last_used_at"]) for d in map(dict, rows))


def skill_ids_in_package(pkg: Any) -> list[str]:
    """Skills whose guidance reference was routed into a context package (`skill://<id>@<version>/…`)."""
    out: list[str] = []
    for slot in getattr(pkg, "slots", []):
        if getattr(slot, "slot", None) != "references":
            continue
        for it in slot.items:
            ref = getattr(it, "source_ref", "") or ""
            m = re.match(r"^skill://([^@]+)@", ref)
            if m and m.group(1) not in out:
                out.append(m.group(1))
    return out


# ====================================================================================== service
SourceFactory = Callable[[], GitHubSource]


class MarketplaceService:
    def __init__(self, store: MarketplaceStore, registry: SkillRegistry, source: SourceFactory | None = None,
                 clock: Callable[[], datetime] = lambda: datetime.now(UTC), max_per_tenant: int = 50) -> None:
        self.store = store
        self.registry = registry
        self.source = source or GitHubSource
        self.clock = clock
        self.max_per_tenant = max_per_tenant

    @staticmethod
    def _need(actor: Actor, *roles: str) -> None:
        if not actor.roles.intersection(roles):
            raise MarketplaceError("FORBIDDEN", f"requires one of {', '.join(roles)}")

    # ---------------------------------------------------------------- read
    def marketplaces(self, tenant_id: str) -> list[Marketplace]:
        items = self.store.items(tenant_id)
        out = []
        for m in self.store.marketplaces(tenant_id):
            mine = [i for i in items if i.marketplace_id == m.marketplace_id]
            out.append(m.model_copy(update={"skills": sum(1 for i in mine if i.kind == "skill"), "connectors": sum(1 for i in mine if i.kind == "connector"),
                                            "imported": sum(1 for i in mine if i.imported_as)}))
        return sorted(out, key=lambda m: (m.status != "ok", -m.score, m.name.lower()))

    def _live_skills(self, tenant_id: str) -> set[str]:
        """Tenant skills still installed (a draft or active version; every version deprecated = uninstalled)."""
        return {v.skill_id for v in self.registry.store.versions(tenant_id) if v.status != "deprecated"}

    def items(self, tenant_id: str, mp_id: str | None = None, kind: Kind | None = None) -> list[MarketplaceItem]:
        its = [i for i in self.store.items(tenant_id, mp_id) if kind is None or i.kind == kind]
        # a skill uninstalled elsewhere (all versions deprecated in /agents/skills) is shown as not installed, so it can be
        # imported again; connectors are reconciled by the console against the platform's integrations
        if any(i.kind == "skill" and i.imported_as for i in its):
            live = self._live_skills(tenant_id)
            its = [i.model_copy(update={"imported_as": None, "imported_sha": None, "imported_by": None, "imported_at": None})
                   if i.kind == "skill" and i.imported_as and i.imported_as not in live else i for i in its]
        return sorted(its, key=lambda i: (not i.importable, -i.score, i.name.lower()))

    # ---------------------------------------------------------------- add / sync / remove
    def add(self, actor: Actor, url: str, ref: str = "") -> Marketplace:
        self._need(actor, "lead", "admin")
        owner, repo, url_ref = parse_github_url(url)
        ref = (ref or url_ref).strip()
        source_url = f"https://github.com/{owner}/{repo}"
        existing = self.store.marketplaces(actor.tenant_id)
        if any(m.source_url.lower() == source_url.lower() and m.ref == ref for m in existing):
            raise MarketplaceError("CONFLICT", "this repository is already added")
        if len(existing) >= self.max_per_tenant:
            raise MarketplaceError("CONFLICT", f"at most {self.max_per_tenant} marketplaces per organization")
        base = slug(repo, 40) or "marketplace"
        if not base[0].isalpha():
            base = f"m-{base}"
        mp_id, n = base, 2
        taken = {m.marketplace_id for m in existing}
        while mp_id in taken:
            mp_id, n = f"{base}-{n}", n + 1
        m = Marketplace(marketplace_id=mp_id, source_url=source_url, ref=ref, name=repo, added_by=actor.principal, added_at=self.clock().isoformat())
        return self._sync(actor.tenant_id, m, owner, repo, first=True)

    def sync(self, actor: Actor, mp_id: str) -> Marketplace:
        self._need(actor, "lead", "admin")
        m = self._get(actor.tenant_id, mp_id)
        owner, repo, _ = parse_github_url(m.source_url)
        return self._sync(actor.tenant_id, m, owner, repo)

    def remove(self, actor: Actor, mp_id: str) -> None:
        """Removes the source and its catalog; skills / connectors already imported stay (they are tenant objects now)."""
        self._need(actor, "admin")
        if not self.store.delete(actor.tenant_id, mp_id):
            raise MarketplaceError("NOT_FOUND", f"marketplace {mp_id} not found")

    def _get(self, tenant_id: str, mp_id: str) -> Marketplace:
        m = self.store.get(tenant_id, mp_id)
        if m is None:
            raise MarketplaceError("NOT_FOUND", f"marketplace {mp_id} not found")
        return m

    def _sync(self, tenant_id: str, m: Marketplace, owner: str, repo: str, first: bool = False) -> Marketplace:
        src = self.source()
        now = self.clock()
        try:
            meta_raw = src.repo(owner, repo)
            ref = m.ref or str(meta_raw.get("default_branch") or "main")
            commit = src.commit(owner, repo, ref)
            files = src.tree(owner, repo, commit)
            found = discover(files, lambda p: src.text(owner, repo, commit, p), repo)
        except MarketplaceError as e:
            if first:
                raise  # first add: report the error, store nothing
            failed = m.model_copy(update={"status": "error", "error": str(e), "synced_at": now.isoformat()})
            self.store.upsert(tenant_id, failed, self.store.items(tenant_id, m.marketplace_id))
            return failed
        meta = {"stars": int(meta_raw.get("stargazers_count") or 0), "forks": int(meta_raw.get("forks_count") or 0),
                "pushedAt": meta_raw.get("pushed_at"), "archived": bool(meta_raw.get("archived")),
                "license": ((meta_raw.get("license") or {}).get("spdx_id") if isinstance(meta_raw.get("license"), dict) else None),
                "defaultBranch": meta_raw.get("default_branch"), "topics": list(meta_raw.get("topics") or [])[:10],
                "description": str(meta_raw.get("description") or "")[:300], "fullName": f"{owner}/{repo}"}
        if meta["license"] in (None, "NOASSERTION"):
            meta["license"] = None
        items: list[MarketplaceItem] = []
        for sk in found.skills:
            crit, findings, importable = skill_criteria(sk)
            iid = f"skill:{sk.plugin + '/' if sk.plugin else ''}{slug(sk.name) or slug(posixpath.basename(posixpath.dirname(sk.path)))}"[:300]
            items.append(MarketplaceItem(marketplace_id=m.marketplace_id, item_id=iid, kind="skill", plugin=sk.plugin, name=sk.name, description=sk.description,
                                         path=sk.path, content_sha=sha(sk.raw), body=sk.body[:MAX_BODY], importable=importable, criteria=crit,
                                         findings=findings, score=total(crit)))
        for c in found.connectors:
            crit, findings, importable, cfg = connector_criteria(c)
            iid = f"connector:{c.plugin + '/' if c.plugin else ''}{slug(c.server)}"[:300]
            items.append(MarketplaceItem(marketplace_id=m.marketplace_id, item_id=iid, kind="connector", plugin=c.plugin, name=c.server,
                                         description=str(c.config.get("description") or f"MCP server from {c.plugin or repo}")[:1000], path=c.path,
                                         content_sha=sha(json.dumps(c.config, sort_keys=True)), connector=cfg, importable=importable,
                                         criteria=crit, findings=findings, score=total(crit)))
        # de-duplicate ids (same name in two plugins of one marketplace keeps the first)
        seen: set[str] = set()
        items = [i for i in items if not (i.item_id in seen or seen.add(i.item_id))]  # type: ignore[func-returns-value]
        content_avg = sum(i.score for i in items) / len(items) if items else 0.0
        crit = repo_criteria(meta, found.layout, content_avg, now.date())
        repo_score = total(crit)
        # the repository's standing is part of every item's score (25 %)
        items = [i.model_copy(update={"criteria": [*i.criteria, Criterion(id="repository", label="Repository", points=round(25 * repo_score / 100), max=25,
                                                                         detail=f"repository score {repo_score}")]}) for i in items]
        items = [i.model_copy(update={"score": total(i.criteria)}) for i in items]
        if not items:
            found.notes.append("no skills (SKILL.md) or MCP servers (.mcp.json) found")
        out = m.model_copy(update={
            "name": found.name or repo, "description": (found.description or str(meta["description"]))[:1000], "layout": found.layout,
            "status": "ok", "error": "; ".join(found.notes)[:1000] or None, "commit_sha": commit, "repo_meta": meta,
            "score": repo_score, "criteria": crit, "synced_at": now.isoformat()})
        self.store.upsert(tenant_id, out, items)
        return next(x for x in self.marketplaces(tenant_id) if x.marketplace_id == out.marketplace_id)

    # ---------------------------------------------------------------- import
    def _item(self, tenant_id: str, mp_id: str, item_id: str) -> MarketplaceItem:
        for i in self.store.items(tenant_id, mp_id):
            if i.item_id == item_id:
                return i
        raise MarketplaceError("NOT_FOUND", f"item {item_id} not found in {mp_id}")

    def import_skill(self, actor: Actor, mp_id: str, item_id: str, skill_id: str | None = None) -> SkillVersion:
        """A DRAFT tenant skill version from a marketplace skill (re-import = next version of the same id)."""
        self._need(actor, "lead", "admin")
        m = self._get(actor.tenant_id, mp_id)
        it = self._item(actor.tenant_id, mp_id, item_id)
        if it.kind != "skill":
            raise MarketplaceError("BAD_INPUT", "only skills are imported here; connectors are created as integrations")
        if not it.importable:
            raise MarketplaceError("CONFLICT", f"not importable: {'; '.join(f[len('blocked: '):] for f in it.findings if f.startswith('blocked'))[:300]}")
        sid = skill_id or it.imported_as or f"{mp_id[:62]}/{(slug(it.name) or 'skill')[:62]}"
        summary = it.description or (it.body.split("\n\n")[0] if it.body else it.name)
        v = self.registry.create_version(actor, NewSkillVersion(
            skill_id=sid, title=it.name[:120], summary=re.sub(r"\s+", " ", summary)[:1000], body=it.body,
            change_note=f"imported from {m.source_url}@{(m.commit_sha or '')[:12]}:{it.path}"[:500]))
        self.store.mark_imported(actor.tenant_id, mp_id, item_id, sid, it.content_sha, actor.principal, self.clock().isoformat())
        return v

    def uninstall(self, actor: Actor, mp_id: str, item_id: str) -> MarketplaceItem:
        """Undo an import. Skill: every draft / active tenant version of it is deprecated (agents stop using it; a
        built-in skill of the same id, if any, takes over again). Connector: the console deletes the platform
        integration first (admin), then calls this to forget it. Either way the item can be imported again."""
        it = self._item(actor.tenant_id, mp_id, item_id)
        self._need(actor, "lead", "admin") if it.kind == "skill" else self._need(actor, "admin")
        if it.kind == "skill" and it.imported_as:
            for v in self.registry.store.versions(actor.tenant_id):
                if v.skill_id == it.imported_as and v.status != "deprecated":
                    self.registry.store.set_status(actor.tenant_id, v.skill_id, v.version, "deprecated", None, None)
        self.store.clear_imported(actor.tenant_id, mp_id, item_id)
        return self._item(actor.tenant_id, mp_id, item_id)

    def forget_connector(self, actor: Actor, integration_id: str) -> int:
        """A platform integration was deleted (console): every marketplace item imported as it becomes importable again."""
        self._need(actor, "admin")
        n = 0
        for i in self.store.items(actor.tenant_id):
            if i.kind == "connector" and i.imported_as == integration_id:
                self.store.clear_imported(actor.tenant_id, i.marketplace_id, i.item_id)
                n += 1
        return n

    def mark_connector_imported(self, actor: Actor, mp_id: str, item_id: str, integration_id: str) -> MarketplaceItem:
        self._need(actor, "admin")
        it = self._item(actor.tenant_id, mp_id, item_id)
        if it.kind != "connector":
            raise MarketplaceError("BAD_INPUT", "not a connector")
        if not re.fullmatch(r"int_[0-9a-z]{26}", integration_id):
            raise MarketplaceError("BAD_INPUT", "integrationId must be a platform integration id")
        self.store.mark_imported(actor.tenant_id, mp_id, item_id, integration_id, it.content_sha, actor.principal, self.clock().isoformat())
        return self._item(actor.tenant_id, mp_id, item_id)
