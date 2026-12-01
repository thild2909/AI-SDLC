"""Markdown/JSON sources of the agent catalogue (repo `agents/`).

Agent definitions are vendor-neutral Markdown (the end models are Claude, OpenAI and DeepSeek) plus typed JSON metadata:

    agents/roles/<role>.md      prose: H1, description paragraph, `## Goals`, instruction sections, `## Completion criteria`
    agents/roles/<role>.json    typed metadata (capabilities, tiers, profiles, skills), schema agents/schema/role.schema.json
    agents/skills/<skill>.md    H1 title, optional `<!-- msn:skill version=… keywords="…" paths="…" -->` marker,
                                summary paragraph (router entry), body (guidance, loaded when routed)
    agents/shared/*.md          shared prose: platform-rules section, completion + untrusted-content notices, output contract

Instruction sections carry their id and ownership in a marker comment right below the heading:

    ## Engineering rules
    <!-- msn:section id=engineering-rules ownership=code -->
    - body ...

This module only parses; `roles.py` validates the merged result as a `RoleDefinition`.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

from msn_ai.core.repo import find_repo_dir
from msn_ai.core.settings import get_settings

MARKER = "schema/role.schema.json"
_SECTION_RE = re.compile(r"^<!--\s*msn:section\s+id=(?P<id>[a-z][a-z0-9-]*)\s+ownership=(?P<own>code|configurable)\s*-->$")
GOALS = "Goals"
COMPLETION = "Completion criteria"


class AgentSourceError(ValueError):
    """An agents/ Markdown or JSON file is malformed."""


def agents_dir(explicit: str | Path | None = None) -> Path:
    """`explicit` → MSN_AGENTS_DIR → walk up to the repo root."""
    return find_repo_dir("agents", MARKER, explicit or get_settings().agents_dir or None)


def _read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8").replace("\r\n", "\n")
    except FileNotFoundError:
        raise AgentSourceError(f"missing agent source file {path}") from None


def _split_h2(text: str, path: Path) -> tuple[str, list[tuple[str, str]]]:
    """→ (preamble before the first `## `, [(heading, body)])."""
    parts = re.split(r"^## (.+)$", text, flags=re.MULTILINE)
    preamble, rest = parts[0], parts[1:]
    if len(rest) % 2:
        raise AgentSourceError(f"{path}: malformed headings")
    return preamble, [(rest[i].strip(), rest[i + 1].strip()) for i in range(0, len(rest), 2)]


def _bullets(body: str, path: Path, heading: str) -> list[str]:
    items = [ln[2:].strip() for ln in body.splitlines() if ln.startswith("- ")]
    if not items or any(ln.strip() and not ln.startswith("- ") for ln in body.splitlines()):
        raise AgentSourceError(f"{path}: `## {heading}` must be a non-empty bullet list (one item per line)")
    return items


def parse_section(heading: str, body: str, path: Path) -> dict[str, str]:
    first, _, rest = body.partition("\n")
    m = _SECTION_RE.match(first.strip())
    if m is None:
        raise AgentSourceError(f"{path}: section `## {heading}` needs a `<!-- msn:section id=... ownership=... -->` "
                               "marker on the line below the heading")
    return {"id": m["id"], "title": heading, "body": rest.strip(), "ownership": m["own"]}


def parse_role_markdown(text: str, path: Path = Path("<role.md>")) -> dict[str, Any]:
    """Role prose → {description, goals, instructions (without shared sections), completion_criteria}."""
    preamble, sections = _split_h2(text.replace("\r\n", "\n"), path)
    lines = [ln for ln in preamble.strip().splitlines()]
    if not lines or not lines[0].startswith("# "):
        raise AgentSourceError(f"{path}: must start with an H1 title")
    description = "\n".join(lines[1:]).strip()
    if not description:
        raise AgentSourceError(f"{path}: missing description paragraph below the H1")
    out: dict[str, Any] = {"description": description, "goals": None, "instructions": [], "completion_criteria": None}
    for heading, body in sections:
        if heading == GOALS:
            out["goals"] = _bullets(body, path, heading)
        elif heading == COMPLETION:
            out["completion_criteria"] = _bullets(body, path, heading)
        else:
            out["instructions"].append(parse_section(heading, body, path))
    for key, heading in (("goals", GOALS), ("completion_criteria", COMPLETION)):
        if out[key] is None:
            raise AgentSourceError(f"{path}: missing `## {heading}`")
    return out


def load_shared_section(name: str, root: Path) -> dict[str, str]:
    path = root / "shared" / f"{name}.md"
    _, sections = _split_h2(_read(path), path)
    if len(sections) != 1:
        raise AgentSourceError(f"{path}: a shared section file holds exactly one `## ` section")
    return parse_section(*sections[0], path)


def load_notice(name: str, root: Path | None = None) -> str:
    """Shared single-paragraph prose (`# Title` + paragraph), e.g. completion / untrusted-content notices."""
    path = (root or agents_dir()) / "shared" / f"{name}.md"
    text = _read(path).strip()
    if not text.startswith("# "):
        raise AgentSourceError(f"{path}: must start with an H1 title")
    body = text.partition("\n")[2].strip()
    if not body:
        raise AgentSourceError(f"{path}: empty notice")
    return body


def load_role_metadata(role: str, root: Path) -> dict[str, Any]:
    path = root / "roles" / f"{role}.json"
    try:
        data = json.loads(_read(path))
    except json.JSONDecodeError as e:
        raise AgentSourceError(f"{path}: invalid JSON ({e})") from None
    if not isinstance(data, dict):
        raise AgentSourceError(f"{path}: expected a JSON object")
    return data


def role_files(root: Path) -> list[str]:
    """Role names that have both `<role>.md` and `<role>.json` (a lone file of either kind is an error)."""
    md = {p.stem for p in (root / "roles").glob("*.md")}
    js = {p.stem for p in (root / "roles").glob("*.json")}
    if md != js:
        raise AgentSourceError(f"roles need both .md and .json: only md {sorted(md - js)}, only json {sorted(js - md)}")
    return sorted(md)


DEFAULT_SKILL_VERSION = "1.0.0"
_SKILL_MARKER_RE = re.compile(r"^<!--\s*msn:skill\s+(?P<attrs>.*?)\s*-->$")
_SKILL_ATTR_RE = re.compile(r'([a-z_]+)=(?:"([^"]*)"|(\S+))')
_SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+$")


@dataclass(frozen=True)
class SkillDoc:
    """`agents/skills/<id>.md`:

        # Title
        <!-- msn:skill version=1.1.0 keywords="flaky test, retry" paths="**/*.tf, .github/workflows/**" -->   (optional)

        Summary paragraph (router entry, always loaded for the role).

        Body (guidance; loaded as a skill reference only when routed by `keywords` / `paths`).
    """

    skill_id: str
    title: str
    summary: str
    body: str
    path: Path
    version: str = DEFAULT_SKILL_VERSION
    keywords: tuple[str, ...] = ()
    paths: tuple[str, ...] = ()

    def markdown(self) -> str:
        return f"# {self.title}\n\n{self.summary}\n\n{self.body}\n"


def _csv(v: str) -> tuple[str, ...]:
    return tuple(x.strip() for x in v.split(",") if x.strip())


def parse_skill_marker(line: str, path: Path) -> dict[str, Any] | None:
    m = _SKILL_MARKER_RE.match(line.strip())
    if m is None:
        return None
    attrs = {k: (q if q is not None and q != "" else u) or "" for k, q, u in _SKILL_ATTR_RE.findall(m["attrs"])}
    unknown = set(attrs) - {"version", "keywords", "paths"}
    if unknown:
        raise AgentSourceError(f"{path}: unknown msn:skill attribute(s) {sorted(unknown)}")
    version = attrs.get("version", DEFAULT_SKILL_VERSION)
    if not _SEMVER_RE.match(version):
        raise AgentSourceError(f"{path}: msn:skill version {version!r} is not semver (x.y.z)")
    return {"version": version, "keywords": _csv(attrs.get("keywords", "")), "paths": _csv(attrs.get("paths", ""))}


def load_skill(skill_id: str, root: Path) -> SkillDoc:
    path = root / "skills" / f"{skill_id}.md"
    text = _read(path).strip()
    if not text.startswith("# "):
        raise AgentSourceError(f"{path}: must start with an H1 title")
    title, _, rest = text.partition("\n")
    rest = rest.strip()
    first, _, after = rest.partition("\n")
    meta = parse_skill_marker(first, path)
    if meta is not None:
        rest = after.strip()
    paras = rest.split("\n\n", 1)
    summary = paras[0].strip()
    if not summary or summary.startswith("#"):
        raise AgentSourceError(f"{path}: missing summary paragraph below the H1")
    return SkillDoc(skill_id, title[2:].strip(), summary, paras[1].strip() if len(paras) > 1 else "", path,
                    **(meta or {}))


@lru_cache(maxsize=8)
def load_skills(root: Path) -> dict[str, SkillDoc]:
    return {p.stem: load_skill(p.stem, root) for p in sorted((root / "skills").glob("*.md"))}
