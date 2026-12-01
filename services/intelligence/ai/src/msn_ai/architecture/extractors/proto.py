"""API extractor: `api/proto/**/*.proto` → one `api` diagram per proto package.

Parses package, imports, services (rpcs incl. `stream`), messages (fields: repeated / optional / map, oneof members,
nested messages flattened as `Outer.Inner`) and enums. The diagram of a package holds its service nodes, the
messages reachable from their rpcs (request / response edges) and field edges between messages; references to other
packages become `message` nodes tagged `external`.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from ..model import DiagramModel, Edge, Node
from .reader import RepoReader

PROTO_DIR = "api/proto"
SCALARS = frozenset({"double", "float", "int32", "int64", "uint32", "uint64", "sint32", "sint64", "fixed32", "fixed64",
                     "sfixed32", "sfixed64", "bool", "string", "bytes"})
_TOK = re.compile(r'\s*("(?:[^"\\]|\\.)*"|\'(?:[^\'\\]|\\.)*\'|[A-Za-z_.][A-Za-z0-9_.]*|-?\d+|[{}()\[\];=<>,])')


@dataclass
class Rpc:
    name: str
    request: str
    response: str
    client_streaming: bool = False
    server_streaming: bool = False


@dataclass
class Service:
    name: str
    package: str
    file: str
    rpcs: list[Rpc] = field(default_factory=list)

    @property
    def full(self) -> str:
        return f"{self.package}.{self.name}"


@dataclass
class Field:
    name: str
    type: str
    number: int
    label: str = ""  # repeated | optional | map | oneof:<name>
    key_type: str | None = None


@dataclass
class Message:
    name: str  # Outer.Inner
    package: str
    file: str
    fields: list[Field] = field(default_factory=list)

    @property
    def full(self) -> str:
        return f"{self.package}.{self.name}"


@dataclass
class Enum:
    name: str
    package: str
    file: str
    values: list[tuple[str, int]] = field(default_factory=list)

    @property
    def full(self) -> str:
        return f"{self.package}.{self.name}"


@dataclass
class ProtoFile:
    path: str
    package: str = ""
    imports: list[str] = field(default_factory=list)
    services: list[Service] = field(default_factory=list)
    messages: list[Message] = field(default_factory=list)
    enums: list[Enum] = field(default_factory=list)


def strip_comments(text: str) -> str:
    out, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if c in "\"'":
            j = i + 1
            while j < n and text[j] != c:
                j += 2 if text[j] == "\\" else 1
            out.append(text[i:j + 1])
            i = j + 1
        elif text.startswith("//", i):
            j = text.find("\n", i)
            i = n if j < 0 else j
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2)
            i = n if j < 0 else j + 2
            out.append(" ")
        else:
            out.append(c)
            i += 1
    return "".join(out)


class _P:
    def __init__(self, toks: list[str]) -> None:
        self.t = toks
        self.i = 0

    def peek(self, k: int = 0) -> str:
        j = self.i + k
        return self.t[j] if j < len(self.t) else ""

    def next(self) -> str:
        v = self.peek()
        self.i += 1
        return v

    def skip_statement(self) -> None:
        depth = 0
        while self.i < len(self.t):
            v = self.next()
            if v == "{":
                depth += 1
            elif v == "}":
                depth -= 1
                if depth <= 0:
                    return
            elif v == ";" and depth == 0:
                return

    def skip_brackets(self) -> None:
        if self.peek() == "[":
            while self.i < len(self.t) and self.next() != "]":
                pass


def parse_proto(path: str, text: str) -> ProtoFile:
    toks = [m.group(1) for m in _TOK.finditer(strip_comments(text))]
    p = _P(toks)
    f = ProtoFile(path=path)
    while p.i < len(toks):
        kw = p.next()
        if kw == "package":
            f.package = p.next()
            p.skip_statement()
        elif kw == "import":
            v = p.next()
            if v in ("public", "weak"):
                v = p.next()
            f.imports.append(v.strip("\"'"))
            p.skip_statement()
        elif kw == "service":
            _service(p, f)
        elif kw == "message":
            _message(p, f, "")
        elif kw == "enum":
            _enum(p, f, "")
        elif kw in ("syntax", "option", "edition"):
            p.skip_statement()
        elif kw == ";":
            continue
        else:
            p.skip_statement()
    return f


def _service(p: _P, f: ProtoFile) -> None:
    svc = Service(p.next(), f.package, f.path)
    if p.next() != "{":
        return
    while p.i < len(p.t):
        kw = p.next()
        if kw == "}":
            break
        if kw != "rpc":
            p.skip_statement()
            continue
        name = p.next()
        p.next()  # (
        cs = p.peek() == "stream"
        if cs:
            p.next()
        req = p.next()
        p.next()  # )
        p.next()  # returns
        p.next()  # (
        ss = p.peek() == "stream"
        if ss:
            p.next()
        res = p.next()
        p.next()  # )
        if p.peek() == "{":
            p.skip_statement()
        elif p.peek() == ";":
            p.next()
        svc.rpcs.append(Rpc(name, req, res, cs, ss))
    f.services.append(svc)


def _enum(p: _P, f: ProtoFile, prefix: str) -> None:
    e = Enum(prefix + p.next(), f.package, f.path)
    if p.next() != "{":
        return
    while p.i < len(p.t):
        v = p.next()
        if v == "}":
            break
        if v in ("option", "reserved"):
            p.skip_statement()
            continue
        if p.peek() == "=":
            p.next()
            num = p.next()
            p.skip_brackets()
            if p.peek() == ";":
                p.next()
            try:
                e.values.append((v, int(num)))
            except ValueError:
                pass
    f.enums.append(e)


def _field(p: _P, m: Message, first: str, label: str) -> None:
    lab, typ = label, first
    if first in ("repeated", "optional", "required"):
        lab, typ = (first if not label else label), p.next()
    key = None
    if typ == "map":
        p.next()  # <
        key = p.next()
        p.next()  # ,
        typ = p.next()
        p.next()  # >
        lab = "map"
    name = p.next()
    if p.next() != "=":
        p.skip_statement()
        return
    num = p.next()
    p.skip_brackets()
    if p.peek() == ";":
        p.next()
    try:
        m.fields.append(Field(name, typ, int(num), lab, key))
    except ValueError:
        pass


def _message(p: _P, f: ProtoFile, prefix: str) -> None:
    m = Message(prefix + p.next(), f.package, f.path)
    if p.next() != "{":
        return
    f.messages.append(m)
    while p.i < len(p.t):
        v = p.next()
        if v == "}":
            break
        if v == "message":
            _message(p, f, m.name + ".")
        elif v == "enum":
            _enum(p, f, m.name + ".")
        elif v == "oneof":
            oname = p.next()
            p.next()  # {
            while p.i < len(p.t) and p.peek() != "}":
                t = p.next()
                if t == "option":
                    p.skip_statement()
                    continue
                _field(p, m, t, f"oneof:{oname}")
            p.next()
        elif v in ("option", "reserved", "extensions", "extend", ";"):
            if v != ";":
                p.skip_statement()
        else:
            _field(p, m, v, "")


# ---------------------------------------------------------------------------------------------------------- resolve
@dataclass
class ProtoSet:
    files: list[ProtoFile]
    messages: dict[str, Message] = field(default_factory=dict)
    enums: dict[str, Enum] = field(default_factory=dict)
    services: dict[str, Service] = field(default_factory=dict)

    def __post_init__(self) -> None:
        for f in self.files:
            for m in f.messages:
                self.messages[m.full] = m
            for e in f.enums:
                self.enums[e.full] = e
            for s in f.services:
                self.services[s.full] = s

    @property
    def packages(self) -> list[str]:
        return sorted({f.package for f in self.files if f.package})

    def resolve(self, typ: str, package: str, scope: str = "") -> str | None:
        """Resolve a type reference to a fully-qualified message/enum name (protobuf scoping rules, simplified)."""
        if typ in SCALARS:
            return None
        if typ.startswith("."):
            q = typ[1:]
            return q if q in self.messages or q in self.enums else None
        scopes = []
        parts = scope.split(".") if scope else []
        for k in range(len(parts), -1, -1):
            scopes.append(".".join([package, *parts[:k]]) if package else ".".join(parts[:k]))
        pk = package.split(".")
        for k in range(len(pk) - 1, -1, -1):
            scopes.append(".".join(pk[:k]))
        for sc in scopes:
            q = f"{sc}.{typ}" if sc else typ
            if q in self.messages or q in self.enums:
                return q
        return None

    def short_service_names(self) -> dict[str, str]:
        """short name → full name (ambiguous short names are dropped)."""
        out: dict[str, str] = {}
        dup: set[str] = set()
        for full in self.services:
            short = full.rsplit(".", 1)[-1]
            if short in out:
                dup.add(short)
            out[short] = full
        return {k: v for k, v in out.items() if k not in dup}


def load_protos(reader: RepoReader, rel_dir: str = PROTO_DIR) -> ProtoSet:
    files = [parse_proto(p, reader.read(p)) for p in reader.glob(rel_dir, "*.proto")]
    return ProtoSet(files)


def _node_id(ps: ProtoSet, full: str) -> str:
    return f"enum:{full}" if full in ps.enums else f"msg:{full}"


def package_model(ps: ProtoSet, package: str, max_messages: int = 400) -> DiagramModel:
    nodes: dict[str, Node] = {}
    edges: dict[str, Edge] = {}

    def add_type(full: str) -> str:
        nid = _node_id(ps, full)
        if nid in nodes:
            return nid
        pkg = full.rsplit(".", 1)[0] if "." in full else ""
        external = (ps.messages.get(full) or ps.enums.get(full)) is None or not full.startswith(package + ".")
        short = full[len(package) + 1:] if full.startswith(package + ".") else full
        if full in ps.enums:
            e = ps.enums[full]
            attrs: dict[str, Any] = {"package": e.package, "file": e.file,
                                     "values": [{"name": n, "number": v} for n, v in e.values]}
            nodes[nid] = Node(id=nid, label=short, type="enum", group=pkg, attributes=attrs,
                              tags=["external"] if external else [])
        else:
            m = ps.messages.get(full)
            attrs = {"package": m.package, "file": m.file,
                     "fields": [{"name": x.name, "type": x.type, "number": x.number, "label": x.label,
                                 **({"keyType": x.key_type} if x.key_type else {})} for x in m.fields]} if m else {}
            nodes[nid] = Node(id=nid, label=short, type="message", group=pkg, attributes=attrs,
                              tags=["external"] if external else [])
        return nid

    queue: list[str] = []
    for full in sorted(ps.services):
        s = ps.services[full]
        if s.package != package:
            continue
        sid = f"svc:{full}"
        nodes[sid] = Node(id=sid, label=s.name, type="service", group=package, technology="gRPC", attributes={
            "package": s.package, "file": s.file,
            "rpcs": [{"name": r.name, "request": r.request, "response": r.response,
                      "clientStreaming": r.client_streaming, "serverStreaming": r.server_streaming} for r in s.rpcs]})
        for r in s.rpcs:
            for typ, kind in ((r.request, "request"), (r.response, "response")):
                q = ps.resolve(typ, package)
                if not q:
                    continue
                nid = add_type(q)
                eid = f"{kind}:{full}.{r.name}->{q}"
                edges[eid] = Edge(id=eid, from_=sid, to=nid, type=kind, label=r.name)
                if q.startswith(package + ".") and q in ps.messages:
                    queue.append(q)
    # messages of the package with no service (pure message packages such as msn.common.v1)
    if not any(n.type == "service" for n in nodes.values()):
        queue.extend(sorted(k for k in ps.messages if ps.messages[k].package == package))
    seen: set[str] = set()
    while queue:
        q = queue.pop(0)
        if q in seen or len(seen) >= max_messages:
            continue
        seen.add(q)
        src = add_type(q)
        m = ps.messages[q]
        scope = m.name
        for fld in m.fields:
            t = ps.resolve(fld.type, m.package, scope)
            if not t:
                continue
            dst = add_type(t)
            eid = f"field:{q}.{fld.name}->{t}"
            edges[eid] = Edge(id=eid, from_=src, to=dst, type="field", label=fld.name,
                              attributes={"label": fld.label} if fld.label else {})
            if t.startswith(package + ".") and t in ps.messages:
                queue.append(t)
    files = sorted({f.path for f in ps.files if f.package == package})
    return DiagramModel(nodes=sorted(nodes.values(), key=lambda n: (n.type != "service", n.id)),
                        edges=sorted(edges.values(), key=lambda e: e.id),
                        attributes={"package": package, "files": files,
                                    "imports": sorted({i for f in ps.files if f.package == package for i in f.imports})})
