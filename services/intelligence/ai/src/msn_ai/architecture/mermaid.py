"""Deterministic Mermaid rendering of a diagram model.

Every piece of model text is UNTRUSTED (it may come from an LLM or from repository files). It is escaped so it can
never leave its label: control characters / newlines are collapsed, and characters with syntactic meaning in Mermaid
(`"`, `;`, `%`, `#`, `<`, `>`, backtick, `|`, braces) are replaced by Mermaid entity codes (`#quot;` …). Mermaid ids
are generated (`n0`, `n1`, …) and never taken from the model, so a directive (`click`, `%%{init}`) cannot be formed.
"""
from __future__ import annotations

import re
from typing import Any

from .model import DiagramModel, Edge, Node

_CTRL_RE = re.compile(r"[\x00-\x1f\x7f  ]+")
_ENT = {"#": "#35;", '"': "#quot;", ";": "#59;", "%": "#37;", "<": "#lt;", ">": "#gt;", "`": "#96;", "|": "#124;",
        "{": "#123;", "}": "#125;", "\\": "#92;"}
_WORD_RE = re.compile(r"[^A-Za-z0-9_]+")


def esc(text: Any, limit: int = 300) -> str:
    """Escape untrusted text for use INSIDE a Mermaid label / message text (one line, entity-encoded)."""
    s = _CTRL_RE.sub(" ", str(text if text is not None else "")).strip()
    if len(s) > limit:
        s = s[: limit - 1] + "…"
    return "".join(_ENT.get(c, c) for c in s)


_KEYWORDS = ("click", "style", "classdef", "class", "linkstyle", "direction", "title", "acc", "callback", "end",
             "subgraph", "graph", "flowchart", "erdiagram", "classdiagram", "sequencediagram", "note", "link")


def word(text: Any, fallback: str = "x") -> str:
    """Identifier-safe token (ERD entity / attribute names, class member types). A token that starts with a Mermaid
    keyword is prefixed so it can never be read as a directive."""
    s = _WORD_RE.sub("_", str(text or "")).strip("_") or fallback
    return f"t_{s}" if s.lower().startswith(_KEYWORDS) else s


class _Ids:
    def __init__(self, nodes: list[Node]) -> None:
        self.m = {n.id: f"n{i}" for i, n in enumerate(nodes)}

    def __getitem__(self, k: str) -> str:
        return self.m[k]


def _label(n: Node) -> str:
    parts = [esc(n.label)]
    if n.technology:
        parts.append(f"[{esc(n.technology, 80)}]")
    return "<br/>".join(parts)


_SHAPES = {
    "database": ('[("', '")]'), "datastore": ('[("', '")]'), "person": ('(("', '"))'), "process": ('("', '")'),
    "external": ('[/"', '"/]'), "queue": ('[["', '"]]'), "node": ('[["', '"]]'),
}


def _flowchart(m: DiagramModel, direction: str = "LR") -> str:
    ids = _Ids(m.nodes)
    lines = [f"flowchart {direction}"]
    groups: dict[str, list[Node]] = {}
    loose: list[Node] = []
    for n in m.nodes:
        (groups.setdefault(n.group, []) if n.group else loose).append(n)

    def node_line(n: Node, indent: str) -> str:
        o, c = _SHAPES.get(n.type, ('["', '"]'))
        cls = ""
        if n.type in ("external_system", "external") or "external" in n.tags:
            cls = ":::external"
        elif "proposed" in n.tags:
            cls = ":::proposed"
        return f"{indent}{ids[n.id]}{o}{_label(n)}{c}{cls}"

    for gi, (g, ns) in enumerate(sorted(groups.items())):
        lines.append(f'  subgraph g{gi}["{esc(g)}"]')
        lines.extend(node_line(n, "    ") for n in ns)
        lines.append("  end")
    lines.extend(node_line(n, "  ") for n in loose)
    for e in m.edges:
        arrow = "-.->" if e.type in ("async",) or "proposed" in (e.attributes.get("tags") or []) else "-->"
        lab = f'|"{esc(e.label)}"|' if e.label else ""
        lines.append(f"  {ids[e.from_]} {arrow}{lab} {ids[e.to]}")
    lines.append("  classDef external stroke-dasharray: 5 5")
    lines.append("  classDef proposed stroke-dasharray: 2 2")
    return "\n".join(lines) + "\n"


def _sequence(m: DiagramModel) -> str:
    ids = _Ids(m.nodes)
    lines = ["sequenceDiagram"]
    for n in m.nodes:
        kw = "actor" if n.type == "person" else "participant"
        lines.append(f"  {kw} {ids[n.id]} as {esc(n.label)}")

    def key(e: Edge) -> tuple[int, int]:
        return (e.order if e.order is not None else 1_000_000, m.edges.index(e))

    for e in sorted(m.edges, key=key):
        arrow = {"async": "-)", "reply": "-->>"}.get(e.type or "", "->>")
        lines.append(f"  {ids[e.from_]}{arrow}{ids[e.to]}: {esc(e.label or '')}")
    return "\n".join(lines) + "\n"


def _erd(m: DiagramModel) -> str:
    names: dict[str, str] = {}
    used: set[str] = set()
    for n in m.nodes:
        base = word(n.label.replace(".", "__"))
        name, i = base, 2
        while name in used:
            name, i = f"{base}_{i}", i + 1
        used.add(name)
        names[n.id] = name
    lines = ["erDiagram"]
    for n in m.nodes:
        cols = n.attributes.get("columns") or []
        if not cols:
            lines.append(f"  {names[n.id]} {{")
            lines.append("  }")
            continue
        lines.append(f"  {names[n.id]} {{")
        for c in cols:
            if not isinstance(c, dict):
                continue
            keys = []
            if c.get("pk"):
                keys.append("PK")
            if c.get("references"):
                keys.append("FK")
            k = f" {','.join(keys)}" if keys else ""
            lines.append(f"    {word(str(c.get('type') or '').replace('[]', '_array'), 'any')} {word(c.get('name'))}{k}")
        lines.append("  }")
    for e in m.edges:
        lines.append(f'  {names[e.from_]} }}o--|| {names[e.to]} : "{esc(e.label or e.type or "fk", 120)}"')
    return "\n".join(lines) + "\n"


def _api(m: DiagramModel) -> str:
    ids = _Ids(m.nodes)
    lines = ["classDiagram"]
    for n in m.nodes:
        lines.append(f'  class {ids[n.id]}["{esc(n.label)}"] {{')
        if n.type == "service":
            lines.append("    <<service>>")
            for r in n.attributes.get("rpcs") or []:
                if isinstance(r, dict):
                    req = ("stream " if r.get("clientStreaming") else "") + word(r.get("request"))
                    res = ("stream " if r.get("serverStreaming") else "") + word(r.get("response"))
                    lines.append(f"    +{word(r.get('name'))}({req}) {res}")
        elif n.type == "enum":
            lines.append("    <<enumeration>>")
            for v in (n.attributes.get("values") or [])[:50]:
                lines.append(f"    {word(v.get('name') if isinstance(v, dict) else v)}")
        else:
            for f in (n.attributes.get("fields") or [])[:60]:
                if isinstance(f, dict):
                    lab = "List~" if f.get("label") == "repeated" else ""
                    t = word(str(f.get("type", "")).split(".")[-1], "any")
                    lines.append(f"    +{lab}{t}{'~' if lab else ''} {word(f.get('name'))}")
        lines.append("  }")
    for e in m.edges:
        arrow = "..>" if e.type in ("request", "response") else "-->"
        lab = f" : {esc(e.label)}" if e.label else ""
        lines.append(f"  {ids[e.from_]} {arrow} {ids[e.to]}{lab}")
    return "\n".join(lines) + "\n"


def render(kind: str, model: DiagramModel | dict[str, Any]) -> str:
    m = model if isinstance(model, DiagramModel) else DiagramModel.model_validate(model)
    if kind == "sequence":
        return _sequence(m)
    if kind == "erd":
        return _erd(m)
    if kind == "api":
        return _api(m)
    if kind == "deployment":
        return _flowchart(m, "TB")
    return _flowchart(m, "LR")


__all__ = ["esc", "render", "word"]
