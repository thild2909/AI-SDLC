"""ERD extractor: PostgreSQL migrations (`db/postgres/migrations/*.sql`, applied in file order) → `erd` diagram model.

Handles CREATE TABLE [IF NOT EXISTS], column types (arrays, `vector(256)`, multi-word types), NOT NULL, DEFAULT with
nested parentheses, inline PRIMARY KEY / UNIQUE / REFERENCES, table-level PRIMARY KEY / UNIQUE / FOREIGN KEY /
CHECK / CONSTRAINT, ALTER TABLE ADD/DROP COLUMN and ADD CONSTRAINT … FOREIGN KEY. Comments are stripped outside string
literals; dollar-quoted bodies (DO $$ … $$, functions) are ignored.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from ..model import DiagramModel, Edge, Node
from .reader import RepoReader

MIGRATIONS_DIR = "db/postgres/migrations"

_IDENT = r'(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)'
_QNAME = rf"{_IDENT}(?:\s*\.\s*{_IDENT})?"
_CREATE_RE = re.compile(rf"^\s*CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\s+"
                        rf"(?:IF\s+NOT\s+EXISTS\s+)?({_QNAME})\s*\(", re.IGNORECASE | re.DOTALL)
_ALTER_RE = re.compile(rf"^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?({_QNAME})\s+(.*)$",
                       re.IGNORECASE | re.DOTALL)
_DROP_RE = re.compile(rf"^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?({_QNAME}(?:\s*,\s*{_QNAME})*)", re.IGNORECASE)
_STOP = {"NOT", "NULL", "DEFAULT", "PRIMARY", "REFERENCES", "CHECK", "UNIQUE", "CONSTRAINT", "GENERATED", "COLLATE"}
_TABLE_CONSTRAINT = {"PRIMARY", "UNIQUE", "FOREIGN", "CHECK", "CONSTRAINT", "EXCLUDE", "LIKE"}


# ---------------------------------------------------------------------------------------------------------- lexing
def strip_sql(text: str) -> str:
    """Remove comments and dollar-quoted bodies (outside string literals); keep string literals intact."""
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c == "'":
            j = i + 1
            while j < n:
                if text[j] == "'" and j + 1 < n and text[j + 1] == "'":
                    j += 2
                    continue
                if text[j] == "'":
                    break
                j += 1
            out.append(text[i:j + 1])
            i = j + 1
        elif c == '"':
            j = text.find('"', i + 1)
            j = n - 1 if j < 0 else j
            out.append(text[i:j + 1])
            i = j + 1
        elif text.startswith("--", i):
            j = text.find("\n", i)
            i = n if j < 0 else j
        elif text.startswith("/*", i):
            depth, j = 1, i + 2
            while j < n and depth:
                if text.startswith("/*", j):
                    depth, j = depth + 1, j + 2
                elif text.startswith("*/", j):
                    depth, j = depth - 1, j + 2
                else:
                    j += 1
            out.append(" ")
            i = j
        elif c == "$":
            m = re.match(r"\$([A-Za-z_][A-Za-z0-9_]*)?\$", text[i:])
            if m:
                tag = m.group(0)
                end = text.find(tag, i + len(tag))
                out.append(" $BODY$ ")
                i = n if end < 0 else end + len(tag)
            else:
                out.append(c)
                i += 1
        else:
            out.append(c)
            i += 1
    return "".join(out)


def split_top(text: str, sep: str = ",") -> list[str]:
    """Split on `sep` outside parentheses and string literals."""
    parts: list[str] = []
    depth, buf, i, n = 0, [], 0, len(text)
    while i < n:
        c = text[i]
        if c == "'":
            j = i + 1
            while j < n and not (text[j] == "'" and not (j + 1 < n and text[j + 1] == "'")):
                j += 2 if text[j] == "'" else 1
            buf.append(text[i:j + 1])
            i = j + 1
            continue
        if c == '"':
            j = text.find('"', i + 1)
            j = n - 1 if j < 0 else j
            buf.append(text[i:j + 1])
            i = j + 1
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
        if c == sep and depth == 0:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(c)
        i += 1
    if "".join(buf).strip():
        parts.append("".join(buf))
    return [p.strip() for p in parts if p.strip()]


def _matching_paren(text: str, open_idx: int) -> int:
    depth, i, n = 0, open_idx, len(text)
    while i < n:
        c = text[i]
        if c == "'":
            j = i + 1
            while j < n and not (text[j] == "'" and not (j + 1 < n and text[j + 1] == "'")):
                j += 2 if text[j] == "'" else 1
            i = j + 1
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


_TOKEN_RE = re.compile(r"""\s*(?:('(?:[^']|'')*')|("[^"]+")|(\[\])|([A-Za-z_][A-Za-z0-9_$]*(?:\s*\.\s*[A-Za-z_"][A-Za-z0-9_$"]*)*)|(::)|(\S))""")


def tokens(text: str) -> list[str]:
    """Tokens with balanced parenthesised groups kept as one token (e.g. `(256)`, `(a, b)`)."""
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        while i < n and text[i].isspace():
            i += 1
        if i >= n:
            break
        if text[i] == "(":
            j = _matching_paren(text, i)
            j = n - 1 if j < 0 else j
            out.append(text[i:j + 1])
            i = j + 1
            continue
        m = _TOKEN_RE.match(text, i)
        if not m or m.end() == i:
            out.append(text[i])
            i += 1
            continue
        out.append(m.group(0).strip())
        i = m.end()
    return out


def join_tokens(toks: list[str]) -> str:
    """Re-join tokens: no space before a parenthesised group / `[]` / `::` (never touches string literals)."""
    out = ""
    for t in toks:
        if out and not (t.startswith(("(", "[]", "::")) or out.endswith("::")):
            out += " "
        out += t
    return out


def unquote(name: str) -> str:
    return ".".join(p.strip().strip('"') for p in re.split(r"\s*\.\s*", name.strip()))


def qualify(name: str, default_schema: str = "public") -> str:
    n = unquote(name)
    return n if "." in n else f"{default_schema}.{n}"


def _cols(group: str) -> list[str]:
    return [unquote(c) for c in split_top(group.strip()[1:-1])] if group.startswith("(") else [unquote(group)]


# ---------------------------------------------------------------------------------------------------------- model
@dataclass
class Column:
    name: str
    type: str
    nullable: bool = True
    pk: bool = False
    default: str | None = None
    references: str | None = None  # "<schema>.<table>(<col>)"
    unique: bool = False

    def wire(self) -> dict[str, Any]:
        d: dict[str, Any] = {"name": self.name, "type": self.type, "nullable": self.nullable, "pk": self.pk}
        if self.default is not None:
            d["default"] = self.default
        if self.references:
            d["references"] = self.references
        if self.unique:
            d["unique"] = True
        return d


@dataclass
class ForeignKey:
    columns: list[str]
    ref_table: str
    ref_columns: list[str]
    name: str | None = None


@dataclass
class Table:
    schema: str
    name: str
    columns: dict[str, Column] = field(default_factory=dict)
    primary_key: list[str] = field(default_factory=list)
    uniques: list[list[str]] = field(default_factory=list)
    foreign_keys: list[ForeignKey] = field(default_factory=list)
    checks: int = 0
    files: list[str] = field(default_factory=list)

    @property
    def qname(self) -> str:
        return f"{self.schema}.{self.name}"


@dataclass
class Schema:
    tables: dict[str, Table] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)


def _parse_column(item: str) -> tuple[Column, ForeignKey | None]:
    toks = tokens(item)
    name = unquote(toks[0])
    i, type_parts = 1, []
    while i < len(toks) and toks[i].upper() not in _STOP:
        type_parts.append(toks[i])
        i += 1
    typ = join_tokens(type_parts) or "unknown"
    col = Column(name=name, type=typ.lower() if not re.search(r'"', typ) else typ)
    fk: ForeignKey | None = None
    while i < len(toks):
        t = toks[i].upper()
        if t == "NOT" and i + 1 < len(toks) and toks[i + 1].upper() == "NULL":
            col.nullable = False
            i += 2
        elif t == "NULL":
            i += 1
        elif t == "PRIMARY":
            col.pk, col.nullable = True, False
            i += 2
        elif t == "UNIQUE":
            col.unique = True
            i += 1
        elif t == "CONSTRAINT":
            i += 2
        elif t == "DEFAULT":
            j = i + 1
            while j < len(toks) and toks[j].upper() not in _STOP:
                j += 1
            col.default = join_tokens(toks[i + 1:j])
            i = j
        elif t == "CHECK" or t == "COLLATE":
            i += 2
        elif t == "GENERATED":
            j = i + 1
            while j < len(toks) and toks[j].upper() not in _STOP - {"GENERATED"}:
                j += 1
            i = j
        elif t == "REFERENCES":
            ref = qualify(toks[i + 1]) if i + 1 < len(toks) else "public.unknown"
            i += 2
            ref_cols: list[str] = []
            if i < len(toks) and toks[i].startswith("("):
                ref_cols = _cols(toks[i])
                i += 1
            while i < len(toks) and toks[i].upper() in ("ON", "DELETE", "UPDATE", "CASCADE", "RESTRICT", "SET",
                                                        "NO", "ACTION", "DEFERRABLE", "INITIALLY", "DEFERRED",
                                                        "IMMEDIATE", "MATCH", "FULL", "SIMPLE"):
                i += 1
            fk = ForeignKey([name], ref, ref_cols)
        else:
            i += 1
    return col, fk


def _apply_table_constraint(t: Table, item: str) -> None:
    toks = tokens(item)
    if toks and toks[0].upper() == "CONSTRAINT":
        cname = unquote(toks[1]) if len(toks) > 1 else None
        toks = toks[2:]
    else:
        cname = None
    if not toks:
        return
    head = toks[0].upper()
    if head == "PRIMARY" and len(toks) >= 3:
        t.primary_key = _cols(toks[2])
        for c in t.primary_key:
            if c in t.columns:
                t.columns[c].pk, t.columns[c].nullable = True, False
    elif head == "UNIQUE":
        grp = next((x for x in toks[1:] if x.startswith("(")), None)
        if grp:
            t.uniques.append(_cols(grp))
    elif head == "FOREIGN" and len(toks) >= 5:
        cols = _cols(toks[2])
        ri = next((k for k, x in enumerate(toks) if x.upper() == "REFERENCES"), -1)
        if ri < 0 or ri + 1 >= len(toks):
            return
        ref = qualify(toks[ri + 1])
        ref_cols = _cols(toks[ri + 2]) if ri + 2 < len(toks) and toks[ri + 2].startswith("(") else []
        t.foreign_keys.append(ForeignKey(cols, ref, ref_cols, cname))
    elif head in ("CHECK", "EXCLUDE"):
        t.checks += 1


def _add_column(t: Table, item: str) -> None:
    col, fk = _parse_column(item)
    t.columns[col.name] = col
    if col.pk:
        t.primary_key = [col.name]
    if fk:
        t.foreign_keys.append(fk)


def parse_migrations(files: list[tuple[str, str]]) -> Schema:
    """Apply (path, sql) migrations in order and return the resulting schema."""
    s = Schema()
    for path, raw in files:
        for stmt in split_top(strip_sql(raw), ";"):
            try:
                _statement(s, path, stmt)
            except Exception as exc:  # noqa: BLE001 - one bad statement never drops the whole ERD
                s.warnings.append(f"{path}: could not parse statement ({exc}): {stmt[:80]!r}")
    return s


def _statement(s: Schema, path: str, stmt: str) -> None:
    m = _CREATE_RE.match(stmt)
    if m:
        q = qualify(m.group(1))
        open_idx = m.end() - 1
        close = _matching_paren(stmt, open_idx)
        body = stmt[open_idx + 1:close if close > 0 else len(stmt)]
        schema, name = q.split(".", 1)
        if q in s.tables:  # CREATE TABLE IF NOT EXISTS of an existing table: no-op
            if path not in s.tables[q].files:
                s.tables[q].files.append(path)
            return
        t = Table(schema, name, files=[path])
        for item in split_top(body):
            first = tokens(item)[0].upper() if tokens(item) else ""
            if first in _TABLE_CONSTRAINT:
                _apply_table_constraint(t, item)
            else:
                _add_column(t, item)
        s.tables[q] = t
        return
    m = _ALTER_RE.match(stmt)
    if m:
        q = qualify(m.group(1))
        found = s.tables.get(q)
        if found is None:
            return
        t = found
        touched = False
        for action in split_top(m.group(2)):
            toks = tokens(action)
            if not toks:
                continue
            up = [x.upper() for x in toks[:6]]
            if up[0] == "ADD":
                rest = toks[1:]
                if rest and rest[0].upper() == "COLUMN":
                    rest = rest[1:]
                if len(rest) >= 3 and [x.upper() for x in rest[:3]] == ["IF", "NOT", "EXISTS"]:
                    rest = rest[3:]
                if rest and rest[0].upper() in _TABLE_CONSTRAINT:
                    _apply_table_constraint(t, " ".join(rest))
                elif rest:
                    _add_column(t, " ".join(rest))
                touched = True
            elif up[0] == "DROP" and len(up) > 1 and up[1] != "CONSTRAINT":
                rest = toks[1:]
                if rest and rest[0].upper() == "COLUMN":
                    rest = rest[1:]
                if len(rest) >= 2 and rest[0].upper() == "IF" and rest[1].upper() == "EXISTS":
                    rest = rest[2:]
                if rest:
                    cname = unquote(rest[0])
                    t.columns.pop(cname, None)
                    t.foreign_keys = [f for f in t.foreign_keys if cname not in f.columns]
                    touched = True
            elif up[0] == "RENAME" and len(toks) >= 4 and up[1] == "COLUMN":
                old, new = unquote(toks[2]), unquote(toks[4]) if len(toks) > 4 else unquote(toks[3])
                if old in t.columns:
                    t.columns[old].name = new
                    t.columns = {(new if k == old else k): v for k, v in t.columns.items()}
                    t.primary_key = [new if k == old else k for k in t.primary_key]
                    touched = True
        if touched and path not in t.files:
            t.files.append(path)
        return
    m = _DROP_RE.match(stmt)
    if m:
        for name in split_top(m.group(1)):
            s.tables.pop(qualify(name), None)


def _ref_target(s: Schema, fk: ForeignKey) -> tuple[str, list[str]]:
    target = s.tables.get(fk.ref_table)
    ref_cols = fk.ref_columns or (target.primary_key if target else [])
    return fk.ref_table, ref_cols


def schema_to_model(s: Schema) -> DiagramModel:
    nodes: list[Node] = []
    edges: list[Edge] = []
    for q in sorted(s.tables):
        t = s.tables[q]
        fk_cols = {c: f for f in t.foreign_keys for c in f.columns}
        cols = []
        for c in t.columns.values():
            w = c.wire()
            if c.name in fk_cols:  # expose the (resolved) FK target on the column
                ref, rc = _ref_target(s, fk_cols[c.name])
                idx = fk_cols[c.name].columns.index(c.name)
                w["references"] = f"{ref}({rc[idx]})" if idx < len(rc) else ref
            cols.append(w)
        attrs: dict[str, Any] = {"schema": t.schema, "columns": cols, "primaryKey": list(t.primary_key)}
        if t.uniques:
            attrs["unique"] = t.uniques
        if t.checks:
            attrs["checks"] = t.checks
        attrs["files"] = list(t.files)
        nodes.append(Node(id=f"table:{q}", label=q, type="table", group=t.schema, technology="PostgreSQL",
                          attributes=attrs))
    known = {n.id for n in nodes}
    for q in sorted(s.tables):
        t = s.tables[q]
        for fk in t.foreign_keys:
            ref, ref_cols = _ref_target(s, fk)
            to = f"table:{ref}"
            if to not in known:
                s.warnings.append(f"{q}: foreign key to unknown table {ref}")
                continue
            eid = f"fk:{q}({','.join(fk.columns)})->{ref}"
            if any(e.id == eid for e in edges):
                continue
            edges.append(Edge(id=eid, from_=f"table:{q}", to=to, type="fk",
                              label=",".join(fk.columns),
                              attributes={"columns": fk.columns, "refColumns": ref_cols,
                                          **({"name": fk.name} if fk.name else {})}))
    return DiagramModel(nodes=nodes, edges=edges, attributes={"tables": len(nodes), "foreignKeys": len(edges)})


def migration_files(reader: RepoReader, rel_dir: str = MIGRATIONS_DIR) -> list[str]:
    return sorted(p for p in reader.glob(rel_dir, "*.sql") if re.match(r"^\d{4}_.*\.sql$", p.rsplit("/", 1)[-1]))


def extract_erd(reader: RepoReader, rel_dir: str = MIGRATIONS_DIR) -> tuple[DiagramModel, Schema, list[str]]:
    files = migration_files(reader, rel_dir)
    s = parse_migrations([(f, reader.read(f)) for f in files])
    return schema_to_model(s), s, files
