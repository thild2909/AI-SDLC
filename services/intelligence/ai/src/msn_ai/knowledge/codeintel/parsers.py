"""Tree-sitter parsers (via tree_sitter_language_pack): symbols, imports and HTTP routes per language.

Replaces the regex/lexer heuristics of the TypeScript v2 reference. Because we walk real syntax trees, comments,
strings, template literals, docstrings and regex literals can never produce phantom symbols or routes.

Languages: TypeScript/TSX/JavaScript, Python, PHP, Go, Java.
Routes: Express/Koa-style `x.get('/p')`, Fastify `route({method,url})`, `router.route('/p').get()`, same-file mounts,
NestJS `@Controller`/`@Get` decorators; Laravel `Route::*` (prefix groups, resource/apiResource, implicit `/api`);
FastAPI/Flask decorators with `APIRouter(prefix)` / `Blueprint(url_prefix)` / `include_router(prefix)`; Go net/http
(`HandleFunc`, Go 1.22 `"METHOD /path"` patterns), gin/echo/chi (incl. `Group` prefixes); Spring `@*Mapping`.
"""
from __future__ import annotations

import re
import threading
from collections.abc import Callable, Iterator
from typing import Final

from tree_sitter import Language as TsLanguage
from tree_sitter import Node, Parser

from ..identity import normalize_http_path
from .types import CodeSymbol, FileParse, Framework, ImportRef, RouteRef, SymbolKind


class ParserUnavailable(RuntimeError):
    """The tree-sitter grammar for a language could not be loaded (not downloaded / offline)."""


_LANG_CACHE: dict[str, TsLanguage] = {}
_LOCK = threading.Lock()


def ts_language(name: str) -> TsLanguage:
    with _LOCK:
        if name not in _LANG_CACHE:
            try:
                import tree_sitter_language_pack as pack
                _LANG_CACHE[name] = pack.get_language(name)
            except Exception as exc:
                raise ParserUnavailable(f"tree-sitter grammar '{name}' unavailable: {exc}") from exc
        return _LANG_CACHE[name]


def parse_tree(source: bytes, language: str) -> Node:
    return Parser(ts_language(language)).parse(source).root_node


# --------------------------------------------------------------------------------------------- helpers
def _t(n: Node | None) -> str:
    return n.text.decode("utf-8", "replace") if n is not None and n.text is not None else ""


def _line(n: Node) -> int:
    return n.start_point[0] + 1


def _end(n: Node) -> int:
    return n.end_point[0] + 1


def _sig(n: Node) -> str:
    return _t(n).split("\n", 1)[0].strip()[:200]


def _f(n: Node, field: str) -> Node | None:
    return n.child_by_field_name(field)


def _walk(n: Node) -> Iterator[Node]:
    stack = [n]
    while stack:
        cur = stack.pop()
        yield cur
        stack.extend(reversed(cur.children))


def _str_value(n: Node | None) -> str | None:
    """Literal string value (no interpolation) of a string-ish node."""
    if n is None:
        return None
    if n.type in ("argument",) and n.named_children:
        return _str_value(n.named_children[0])
    if n.type in ("string", "string_literal", "interpreted_string_literal", "raw_string_literal",
                  "encapsed_string", "template_string"):
        if any(c.type in ("template_substitution", "interpolation", "variable_name") for c in n.named_children):
            return None
        raw = _t(n)
        if raw[:1] in "'\"`" and raw[-1:] == raw[:1]:
            return raw[1:-1]
        m = re.match(r"^[rbuf]*(['\"]{1,3})(.*)\1$", raw, re.DOTALL | re.IGNORECASE)
        return m.group(2) if m else None
    return None


def _join(*parts: str) -> str:
    segs = [p.strip("/") for p in parts if p and p != "/"]
    return "/" + "/".join(s for s in segs if s)


def _route(method: str, path: str, line: int, fw: Framework, handler: str | None) -> RouteRef:
    m = method.upper()
    m = "ANY" if m in ("ALL", "ANY", "*") else m
    return RouteRef(m, path, normalize_http_path(path), line, fw, handler or None)


# ===================================================================================== TypeScript / JavaScript
_HTTP_JS: Final = frozenset({"get", "post", "put", "patch", "delete", "head", "options", "all"})
_NOT_ROUTERS: Final = frozenset({"map", "cache", "headers", "params", "searchParams", "store", "localStorage", "axios",
                                 "http", "fetch", "request", "client", "api", "supertest", "agent", "res", "response",
                                 "req", "Object", "Reflect", "this", "set", "weakMap", "formData", "url"})
_NEST_METHODS: Final = {"Get": "GET", "Post": "POST", "Put": "PUT", "Patch": "PATCH", "Delete": "DELETE",
                        "Head": "HEAD", "Options": "OPTIONS", "All": "ANY"}


def _js_private(member: Node) -> bool:
    for c in member.children:
        if c.type == "accessibility_modifier" and _t(c) in ("private", "protected"):
            return True
    name = _f(member, "name")
    return name is not None and (name.type == "private_property_identifier" or _t(name).startswith("#"))


def _decorator_call(dec: Node) -> tuple[str, list[Node]] | None:
    call = next((c for c in dec.named_children if c.type in ("call_expression", "identifier")), None)
    if call is None:
        return None
    if call.type == "identifier":
        return _t(call), []
    fn, args = _f(call, "function"), _f(call, "arguments")
    return _t(fn), list(args.named_children) if args is not None else []


def parse_js(source: bytes, language: str) -> FileParse:
    root = parse_tree(source, language)
    out = FileParse()
    exported_names: set[str] = set()

    def add(name: str, kind: SymbolKind, node: Node, exported: bool, parent: str | None = None) -> None:
        q = f"{parent}.{name}" if parent else name
        out.symbols.append(CodeSymbol(name, kind, exported, _line(node), _end(node), _sig(node), q, parent))

    def decl(n: Node, exported: bool, anchor: Node) -> None:
        t = n.type
        name = _t(_f(n, "name"))
        if t in ("function_declaration", "generator_function_declaration", "function_signature"):
            add(name, "function", anchor, exported)
        elif t in ("class_declaration", "abstract_class_declaration", "class"):
            if not name:
                return
            add(name, "class", anchor, exported)
            body = _f(n, "body")
            for m in body.named_children if body is not None else []:
                if m.type in ("method_definition", "abstract_method_signature", "method_signature"):
                    mname = _t(_f(m, "name"))
                    if mname and mname != "constructor":
                        add(mname.lstrip("#"), "method", m, exported and not _js_private(m), name)
        elif t == "interface_declaration":
            add(name, "interface", anchor, exported)
        elif t == "type_alias_declaration":
            add(name, "type", anchor, exported)
        elif t == "enum_declaration":
            add(name, "enum", anchor, exported)
        elif t in ("internal_module", "module"):
            add(name, "namespace", anchor, exported)
        elif t in ("lexical_declaration", "variable_declaration"):
            for d in n.named_children:
                if d.type != "variable_declarator":
                    continue
                nm = _f(d, "name")
                if nm is None or nm.type != "identifier":
                    continue
                val = _f(d, "value")
                fn = val is not None and val.type in ("arrow_function", "function_expression", "function",
                                                      "generator_function")
                add(_t(nm), "function" if fn else "variable", anchor, exported)
        elif t == "ambient_declaration":
            for c in n.named_children:
                decl(c, exported, anchor)
        elif t == "expression_statement":
            for c in n.named_children:
                if c.type in ("internal_module", "module"):
                    decl(c, exported, anchor)

    for st in root.named_children:
        t = st.type
        if t == "import_statement":
            src = _str_value(_f(st, "source"))
            if src is None:
                continue
            names: list[str] = []
            clause = next((c for c in st.named_children if c.type == "import_clause"), None)
            for c in clause.named_children if clause is not None else []:
                if c.type == "identifier":
                    names.append("default")
                elif c.type == "namespace_import":
                    names.append("*")
                elif c.type == "named_imports":
                    names += [_t(_f(s, "name")) for s in c.named_children if s.type == "import_specifier"]
            type_only = bool(re.match(r"^import\s+type\b", _t(st)))
            out.imports.append(ImportRef(src, tuple(names), _line(st), "static" if clause is not None else "side_effect",
                                         type_only))
        elif t == "export_statement":
            src = _str_value(_f(st, "source"))
            clause = next((c for c in st.named_children if c.type == "export_clause"), None)
            if src is not None:
                names = [_t(_f(s, "name")) for s in clause.named_children] if clause is not None else ["*"]
                out.imports.append(ImportRef(src, tuple(names), _line(st), "reexport"))
                continue
            d = _f(st, "declaration")
            if d is not None:
                decl(d, True, st if not st.children or st.children[0].type != "decorator" else d)
            elif clause is not None:
                exported_names |= {_t(_f(s, "alias") or _f(s, "name")) for s in clause.named_children}
                exported_names |= {_t(_f(s, "name")) for s in clause.named_children}
            else:
                val = _f(st, "value")
                if val is not None and val.type == "identifier":
                    exported_names.add(_t(val))
                elif val is not None and val.type in ("class", "function_expression", "function", "arrow_function"):
                    decl(val, True, st)
        else:
            decl(st, False, st)
            # CommonJS exports
            if t == "expression_statement" and st.named_children and st.named_children[0].type == "assignment_expression":
                asg = st.named_children[0]
                left, right = _t(_f(asg, "left")), _f(asg, "right")
                if left == "module.exports" and right is not None and right.type == "object":
                    for p in right.named_children:
                        exported_names.add(_t(_f(p, "key")) if p.type == "pair" else _t(p))
                elif left.startswith(("exports.", "module.exports.")):
                    is_fn = right is not None and right.type in ("arrow_function", "function_expression", "function")
                    add(left.rsplit(".", 1)[1], "function" if is_fn else "variable", st, True)
    if exported_names:
        out.symbols = [s if s.parent or s.name not in exported_names or s.exported else
                       CodeSymbol(s.name, s.kind, True, s.line, s.end_line, s.signature, s.qualified_name, s.parent)
                       for s in out.symbols]

    # dynamic import / require anywhere; routes
    prefixes: dict[str, str] = {}
    calls = [n for n in _walk(root) if n.type == "call_expression"]
    for c in calls:
        fn, args = _f(c, "function"), _f(c, "arguments")
        argv = list(args.named_children) if args is not None else []
        first = _str_value(argv[0]) if argv else None
        if fn is not None and fn.type == "import" and first is not None:
            out.imports.append(ImportRef(first, ("*",), _line(c), "dynamic"))
        elif fn is not None and _t(fn) == "require" and first is not None:
            out.imports.append(ImportRef(first, ("default",), _line(c), "require"))
        elif fn is not None and fn.type == "member_expression":
            prop = _t(_f(fn, "property"))
            obj = _t(_f(fn, "object"))
            if prop in ("use", "register") and first and first.startswith("/") and len(argv) > 1 \
                    and argv[1].type == "identifier":
                prefixes[_t(argv[1])] = first
            if prop == "register" and argv and argv[0].type == "identifier" and len(argv) > 1 and argv[1].type == "object":
                for p in argv[1].named_children:
                    if p.type == "pair" and _t(_f(p, "key")) == "prefix" and _str_value(_f(p, "value")):
                        prefixes[_t(argv[0])] = _str_value(_f(p, "value")) or ""
    fastify = bool(re.search(rb"\bfastify\b", source))
    for c in calls:
        fn, args = _f(c, "function"), _f(c, "arguments")
        if fn is None or fn.type != "member_expression" or args is None:
            continue
        argv = list(args.named_children)
        prop, obj_node = _t(_f(fn, "property")), _f(fn, "object")
        obj = _t(obj_node)
        first = _str_value(argv[0]) if argv else None
        if prop in _HTTP_JS and first is not None and first.startswith("/") and obj_node is not None:
            if obj_node.type == "call_expression":  # router.route('/p').get(h)
                inner_fn = _f(obj_node, "function")
                inner_args = _f(obj_node, "arguments")
                if inner_fn is not None and _t(_f(inner_fn, "property")) == "route" and inner_args is not None:
                    continue
            if obj in _NOT_ROUTERS or obj.split(".")[-1] in _NOT_ROUTERS:
                continue
            last = argv[-1] if len(argv) > 1 else None
            handler = _t(last) if last is not None and last.type in ("identifier", "member_expression") else None
            out.routes.append(_route(prop, _join(prefixes.get(obj, ""), first), _line(c),
                                     "fastify" if fastify else "express", handler))
        elif prop in _HTTP_JS and obj_node is not None and obj_node.type == "call_expression":
            chain = c
            inner: Node | None = obj_node
            while inner is not None and inner.type == "call_expression":  # .route('/p').get(h).post(h)
                ifn = _f(inner, "function")
                if ifn is None or ifn.type != "member_expression" or _t(_f(ifn, "property")) not in _HTTP_JS:
                    break
                inner = _f(ifn, "object")
            if inner is None or inner.type != "call_expression":
                continue
            inner_fn, inner_args = _f(inner, "function"), _f(inner, "arguments")
            if inner_fn is not None and inner_fn.type == "member_expression" and _t(_f(inner_fn, "property")) == "route":
                rp = _str_value(inner_args.named_children[0]) if inner_args is not None and inner_args.named_children else None
                if rp and rp.startswith("/"):
                    out.routes.append(_route(prop, _join(prefixes.get(_t(_f(inner_fn, "object")), ""), rp),
                                             _line(chain), "express", None))
        elif prop == "route" and argv and argv[0].type == "object":
            url: str | None = None
            method_node: Node | None = None
            handler_node: Node | None = None
            for p in argv[0].named_children:
                if p.type != "pair":
                    continue
                k = _t(_f(p, "key"))
                if k == "url":
                    url = _str_value(_f(p, "value"))
                elif k == "method":
                    method_node = _f(p, "value")
                elif k == "handler":
                    handler_node = _f(p, "value")
            if url and method_node is not None:
                methods = ([_str_value(x) for x in method_node.named_children] if method_node.type == "array"
                           else [_str_value(method_node)])
                for ms in methods:
                    if ms:
                        h = _t(handler_node) if handler_node is not None and handler_node.type in (
                            "identifier", "member_expression") else None
                        out.routes.append(_route(ms, _join(prefixes.get(obj, ""), url), _line(c), "fastify", h))
    # NestJS: @Controller('prefix') class { @Get(':id') method() }
    for cls in (n for n in _walk(root) if n.type in ("class_declaration", "class", "abstract_class_declaration")):
        decs = [c for c in cls.children if c.type == "decorator"]
        if cls.parent is not None and cls.parent.type == "export_statement":
            decs += [c for c in cls.parent.children if c.type == "decorator"]
        ctrl = next((d for d in (_decorator_call(x) for x in decs) if d and d[0] == "Controller"), None)
        if ctrl is None:
            continue
        base = (_str_value(ctrl[1][0]) or "") if ctrl[1] else ""
        body = _f(cls, "body")
        pending: list[tuple[str, str, int]] = []
        for m in body.children if body is not None else []:
            if m.type == "decorator":
                dc = _decorator_call(m)
                if dc and dc[0] in _NEST_METHODS:
                    sub = (_str_value(dc[1][0]) or "") if dc[1] else ""
                    pending.append((_NEST_METHODS[dc[0]], sub, _line(m)))
            elif m.type == "method_definition":
                for meth, sub, ln in pending:
                    out.routes.append(_route(meth, _join(base, sub), ln, "nestjs",
                                             f"{_t(_f(cls, 'name'))}.{_t(_f(m, 'name'))}"))
                pending = []
    return out.finalize()


# ===================================================================================== Python
_PY_HTTP: Final = frozenset({"get", "post", "put", "patch", "delete", "options", "head"})


def parse_python(source: bytes) -> FileParse:
    root = parse_tree(source, "python")
    out = FileParse()
    all_names: set[str] | None = None
    prefixes: dict[str, str] = {}

    def unwrap(n: Node) -> tuple[Node, list[Node]]:
        if n.type == "decorated_definition":
            d = _f(n, "definition")
            return (d if d is not None else n), [c for c in n.named_children if c.type == "decorator"]
        return n, []

    def kwarg(call: Node, key: str) -> Node | None:
        args = _f(call, "arguments")
        for a in args.named_children if args is not None else []:
            if a.type == "keyword_argument" and _t(_f(a, "name")) == key:
                return _f(a, "value")
        return None

    def routes_for(decorators: list[Node], handler: str) -> None:
        for d in decorators:
            call = next((c for c in d.named_children if c.type == "call"), None)
            if call is None:
                continue
            fn = _f(call, "function")
            if fn is None or fn.type != "attribute":
                continue
            obj, attr = _t(_f(fn, "object")), _t(_f(fn, "attribute"))
            args = _f(call, "arguments")
            argv = [a for a in (args.named_children if args is not None else []) if a.type != "keyword_argument"]
            path = _str_value(argv[0]) if argv else None
            if path is None:
                continue
            if attr in _PY_HTTP:
                out.routes.append(_route(attr, _join(prefixes.get(obj, ""), path), _line(d), "fastapi", handler))
            elif attr in ("route", "api_route"):
                mn = kwarg(call, "methods")
                methods = [m for m in ([_str_value(x) for x in mn.named_children] if mn is not None else ["GET"]) if m]
                fw: Framework = "flask" if attr == "route" else "fastapi"
                for m in methods:
                    out.routes.append(_route(m, _join(prefixes.get(obj, ""), path), _line(d), fw, handler))

    def assignment_of(st: Node) -> Node | None:
        if st.type == "assignment":
            return st
        if st.type == "expression_statement" and st.named_children and st.named_children[0].type == "assignment":
            return st.named_children[0]
        return None

    # pass 1: __all__, router prefixes
    for st in root.named_children:
        a = assignment_of(st)
        if a is not None and _f(a, "left") is not None:
            left, right = _t(_f(a, "left")), _f(a, "right")
            if left == "__all__" and right is not None and right.type in ("list", "tuple"):
                all_names = {v for v in (_str_value(x) for x in right.named_children) if v}
            if right is not None and right.type == "call":
                fname = _t(_f(right, "function")).rsplit(".", 1)[-1]
                key = {"APIRouter": "prefix", "Blueprint": "url_prefix"}.get(fname)
                if key:
                    v = _str_value(kwarg(right, key))
                    if v:
                        prefixes[left] = v
    for call in (n for n in _walk(root) if n.type == "call"):
        fn = _f(call, "function")
        if fn is not None and fn.type == "attribute" and _t(_f(fn, "attribute")) == "include_router":
            args = _f(call, "arguments")
            argv = [a for a in (args.named_children if args is not None else []) if a.type != "keyword_argument"]
            pre = _str_value(kwarg(call, "prefix"))
            if argv and pre:
                name = _t(argv[0])
                prefixes[name] = _join(pre, prefixes.get(name, ""))

    def exported(name: str) -> bool:
        return name in all_names if all_names is not None else not name.startswith("_")

    for st in root.named_children:
        t = st.type
        if t == "import_statement":
            for n in st.named_children:
                spec = _t(_f(n, "name") if n.type == "aliased_import" else n)
                out.imports.append(ImportRef(spec, (), _line(st), "static"))
        elif t == "import_from_statement":
            mod = _t(_f(st, "module_name"))
            names = []
            for c in st.children_by_field_name("name"):
                names.append(_t(_f(c, "name") if c.type == "aliased_import" else c))
            if any(c.type == "wildcard_import" for c in st.named_children):
                names.append("*")
            out.imports.append(ImportRef(mod, tuple(names), _line(st), "static"))
        elif t in ("function_definition", "class_definition", "decorated_definition"):
            d, decs = unwrap(st)
            name = _t(_f(d, "name"))
            if d.type == "function_definition":
                out.symbols.append(CodeSymbol(name, "function", exported(name), _line(st), _end(st), _sig(d), name))
                routes_for(decs, name)
            elif d.type == "class_definition":
                out.symbols.append(CodeSymbol(name, "class", exported(name), _line(st), _end(st), _sig(d), name))
                body = _f(d, "body")
                for m in body.named_children if body is not None else []:
                    md, mdecs = unwrap(m)
                    if md.type == "function_definition":
                        mn = _t(_f(md, "name"))
                        out.symbols.append(CodeSymbol(mn, "method", exported(name) and not mn.startswith("_"),
                                                      _line(m), _end(m), _sig(md), f"{name}.{mn}", name))
                        routes_for(mdecs, f"{name}.{mn}")
        else:
            a = assignment_of(st)
            lnode = _f(a, "left") if a is not None else None
            if lnode is not None and lnode.type == "identifier" and _t(lnode) != "__all__":
                vn = _t(lnode)
                vkind: SymbolKind = "constant" if re.fullmatch(r"[A-Z][A-Z0-9_]*", vn) else "variable"
                out.symbols.append(CodeSymbol(vn, vkind, exported(vn), _line(st), _end(st), _sig(st), vn))
    return out.finalize()


# ===================================================================================== PHP
_PHP_HTTP: Final = frozenset({"get", "post", "put", "patch", "delete", "options", "any"})
_RESOURCE_ACTIONS: Final = (("GET", "", "index"), ("GET", "/create", "create"), ("POST", "", "store"),
                            ("GET", "/{id}", "show"), ("GET", "/{id}/edit", "edit"), ("PUT", "/{id}", "update"),
                            ("PATCH", "/{id}", "update"), ("DELETE", "/{id}", "destroy"))


def _php_args(call: Node) -> list[Node]:
    args = _f(call, "arguments")
    return [a.named_children[0] if a.type == "argument" and a.named_children else a
            for a in (args.named_children if args is not None else [])]


def _php_handler(n: Node | None) -> str | None:
    if n is None:
        return None
    if n.type == "array_creation_expression":
        els = [e.named_children[0] for e in n.named_children if e.named_children]
        if len(els) == 2 and els[0].type == "class_constant_access_expression":
            return f"{_t(els[0].named_children[0])}@{_str_value(els[1]) or _t(els[1])}"
    if n.type == "class_constant_access_expression":
        return _t(n.named_children[0])
    s = _str_value(n)
    return s if s and "@" in s else None


def parse_php(source: bytes, file_path: str = "") -> FileParse:
    root = parse_tree(source, "php")
    out = FileParse()
    ns = ""

    def q(name: str) -> str:
        return f"{ns}\\{name}" if ns else name

    def visit_decls(container: Node) -> None:
        nonlocal ns
        for st in container.named_children:
            t = st.type
            if t == "namespace_definition":
                ns = _t(_f(st, "name"))
                out.namespace = ns or out.namespace
                body = _f(st, "body")
                if body is not None:
                    visit_decls(body)
            elif t == "namespace_use_declaration":
                group = next((c for c in st.named_children if c.type == "namespace_use_group"), None)
                base = _t(next((c for c in st.named_children if c.type == "namespace_name"), None)) if group else ""
                clauses = group.named_children if group is not None else [
                    c for c in st.named_children if c.type == "namespace_use_clause"]
                for cl in clauses:
                    if cl.type != "namespace_use_clause":
                        continue
                    target = next((c for c in cl.named_children if c.type in ("qualified_name", "name")), None)
                    alias = _f(cl, "alias")
                    full = _t(target).lstrip("\\")
                    if base:
                        full = f"{base}\\{full}"
                    shown = _t(alias) if alias is not None else full.rsplit("\\", 1)[-1]
                    out.imports.append(ImportRef(full, (shown,), _line(st), "use"))
            elif t in ("class_declaration", "interface_declaration", "trait_declaration", "enum_declaration"):
                name = _t(_f(st, "name"))
                kind: SymbolKind = {"class_declaration": "class", "interface_declaration": "interface",
                                    "trait_declaration": "trait", "enum_declaration": "enum"}[t]  # type: ignore[assignment]
                cq = q(name)
                out.symbols.append(CodeSymbol(name, kind, True, _line(st), _end(st), _sig(st), cq))
                body = _f(st, "body")
                for m in body.named_children if body is not None else []:
                    if m.type == "method_declaration":
                        vis = next((_t(c) for c in m.named_children if c.type == "visibility_modifier"), "public")
                        mn = _t(_f(m, "name"))
                        out.symbols.append(CodeSymbol(mn, "method", vis == "public", _line(m), _end(m), _sig(m),
                                                      f"{cq}::{mn}", cq))
            elif t == "function_definition":
                name = _t(_f(st, "name"))
                out.symbols.append(CodeSymbol(name, "function", True, _line(st), _end(st), _sig(st), q(name)))
            elif t == "const_declaration":
                for el in st.named_children:
                    if el.type == "const_element":
                        nm = next((c for c in el.named_children if c.type == "name"), None)
                        if nm is not None:
                            out.symbols.append(CodeSymbol(_t(nm), "constant", True, _line(st), _end(st), _sig(st),
                                                          q(_t(nm))))

    visit_decls(root)
    for n in _walk(root):
        if n.type in ("require_expression", "require_once_expression", "include_expression", "include_once_expression"):
            s = _str_value(n.named_children[0]) if n.named_children else None
            if s:
                out.imports.append(ImportRef(s, (), _line(n), "include"))

    # ---- Laravel routes
    base = "/api" if re.search(r"(^|/)routes/api\.php$", file_path) else ""

    def chain_prefix(n: Node | None) -> str | None:
        """Prefix declared in a Route::prefix('x')->middleware()->... chain."""
        while n is not None and n.type in ("member_call_expression", "scoped_call_expression"):
            if _t(_f(n, "name")) == "prefix":
                a = _php_args(n)
                return _str_value(a[0]) if a else None
            n = _f(n, "object") if n.type == "member_call_expression" else None
        return None

    def visit_routes(n: Node, prefix: str) -> None:
        if n.type == "member_call_expression" and _t(_f(n, "name")) == "group":
            pre = chain_prefix(_f(n, "object")) or ""
            for a in _php_args(n):
                if a.type in ("anonymous_function", "arrow_function", "anonymous_function_creation_expression"):
                    visit_routes(a, _join(prefix, pre))
            return
        if n.type == "scoped_call_expression" and _t(_f(n, "scope")) == "Route":
            name = _t(_f(n, "name"))
            argv = _php_args(n)
            if name == "group" and argv:
                pre = ""
                if argv[0].type == "array_creation_expression":
                    for el in argv[0].named_children:
                        kv = el.named_children
                        if len(kv) == 2 and _str_value(kv[0]) == "prefix":
                            pre = _str_value(kv[1]) or ""
                for a in argv[1:]:
                    visit_routes(a, _join(prefix, pre))
                return
            if name in _PHP_HTTP and argv and _str_value(argv[0]) is not None:
                out.routes.append(_route(name, _join(prefix, _str_value(argv[0]) or ""), _line(n), "laravel",
                                         _php_handler(argv[1] if len(argv) > 1 else None)))
            elif name == "match" and len(argv) >= 2 and _str_value(argv[1]) is not None:
                methods = [_str_value(e.named_children[0]) for e in argv[0].named_children if e.named_children]
                for m in methods:
                    if m:
                        out.routes.append(_route(m, _join(prefix, _str_value(argv[1]) or ""), _line(n), "laravel",
                                                 _php_handler(argv[2] if len(argv) > 2 else None)))
            elif name in ("resource", "apiResource") and len(argv) >= 2 and _str_value(argv[0]):
                ctrl = _php_handler(argv[1]) or ""
                res_path = _join(prefix, "/{}/".join((_str_value(argv[0]) or "").split(".")))
                for method, suffix, action in _RESOURCE_ACTIONS:
                    if name == "apiResource" and action in ("create", "edit"):
                        continue
                    out.routes.append(_route(method, res_path + suffix, _line(n), "laravel", f"{ctrl}@{action}"))
        for c in n.named_children:
            visit_routes(c, prefix)

    visit_routes(root, base)
    return out.finalize()


# ===================================================================================== Go
_GO_UPPER: Final = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "Any"})
_CHI: Final = {"Get": "GET", "Post": "POST", "Put": "PUT", "Patch": "PATCH", "Delete": "DELETE", "Head": "HEAD",
               "Options": "OPTIONS"}


def parse_go(source: bytes) -> FileParse:
    root = parse_tree(source, "go")
    out = FileParse()
    pkg = ""

    def exp(name: str) -> bool:
        return bool(name) and name[0].isupper()

    for st in root.named_children:
        t = st.type
        if t == "package_clause":
            pkg = _t(st.named_children[0]) if st.named_children else ""
            out.namespace = pkg
        elif t == "import_declaration":
            for spec in (n for n in _walk(st) if n.type == "import_spec"):
                path = _str_value(_f(spec, "path"))
                alias = _f(spec, "name")
                if path is not None:
                    out.imports.append(ImportRef(path, (_t(alias) if alias is not None else path.rsplit("/", 1)[-1],),
                                                 _line(spec), "static"))
        elif t == "function_declaration":
            n = _t(_f(st, "name"))
            out.symbols.append(CodeSymbol(n, "function", exp(n), _line(st), _end(st), _sig(st), f"{pkg}.{n}"))
        elif t == "method_declaration":
            n = _t(_f(st, "name"))
            recv = _f(st, "receiver")
            rtype = next((x for x in _walk(recv) if x.type == "type_identifier"), None) if recv is not None else None
            parent = _t(rtype) if rtype is not None else None
            out.symbols.append(CodeSymbol(n, "method", exp(n), _line(st), _end(st), _sig(st),
                                          f"{pkg}.{parent}.{n}" if parent else f"{pkg}.{n}", parent))
        elif t == "type_declaration":
            for spec in (c for c in st.named_children if c.type in ("type_spec", "type_alias")):
                n = _t(_f(spec, "name"))
                ty = _f(spec, "type")
                kind: SymbolKind = ("struct" if ty is not None and ty.type == "struct_type" else
                                    "interface" if ty is not None and ty.type == "interface_type" else "type")
                out.symbols.append(CodeSymbol(n, kind, exp(n), _line(spec), _end(spec), _sig(spec), f"{pkg}.{n}"))
        elif t in ("const_declaration", "var_declaration"):
            for spec in (n for n in _walk(st) if n.type in ("const_spec", "var_spec")):
                for nm in spec.children_by_field_name("name"):
                    vn = _t(nm)
                    out.symbols.append(CodeSymbol(vn, "constant" if t == "const_declaration" else "variable", exp(vn),
                                                  _line(spec), _end(spec), _sig(spec), f"{pkg}.{vn}"))

    # ---- routes: net/http, gin, echo, chi (+ Group prefixes)
    prefixes: dict[str, str] = {}
    fw_of: dict[str, Framework] = {}
    for gn in _walk(root):
        if gn.type in ("short_var_declaration", "assignment_statement"):
            left, right = _f(gn, "left"), _f(gn, "right")
            if left is None or right is None or not right.named_children:
                continue
            call = right.named_children[0]
            if call.type != "call_expression":
                continue
            fn = _f(call, "function")
            if fn is None or fn.type != "selector_expression":
                continue
            target = _t(left.named_children[0]) if left.named_children else _t(left)
            obj, field = _t(_f(fn, "operand")), _t(_f(fn, "field"))
            args = _f(call, "arguments")
            first = _str_value(args.named_children[0]) if args is not None and args.named_children else None
            if field == "Group" and first is not None:
                prefixes[target] = _join(prefixes.get(obj, ""), first)
                fw_of[target] = fw_of.get(obj, "gin")
            elif obj == "gin" and field in ("Default", "New"):
                fw_of[target] = "gin"
            elif obj == "echo" and field == "New":
                fw_of[target] = "echo"
            elif obj == "chi" and field == "NewRouter":
                fw_of[target] = "chi"
    for call in (n for n in _walk(root) if n.type == "call_expression"):
        fn, args = _f(call, "function"), _f(call, "arguments")
        if fn is None or fn.type != "selector_expression" or args is None or not args.named_children:
            continue
        obj, field = _t(_f(fn, "operand")), _t(_f(fn, "field"))
        argv = args.named_children
        first = _str_value(argv[0])
        if first is None:
            continue
        handler = _t(argv[1]) if len(argv) > 1 and argv[1].type in ("identifier", "selector_expression") else None
        if field in ("HandleFunc", "Handle"):
            m = re.match(r"^([A-Z]+)\s+(/\S*)$", first)
            method, path = (m.group(1), m.group(2)) if m else ("ANY", first)
            if path.startswith("/"):
                out.routes.append(_route(method, _join(prefixes.get(obj, ""), path), _line(call),
                                         fw_of.get(obj, "nethttp"), handler))
        elif first.startswith("/") and (field in _GO_UPPER or (field in _CHI and fw_of.get(obj) == "chi")):
            method = "ANY" if field == "Any" else _CHI.get(field, field)
            out.routes.append(_route(method, _join(prefixes.get(obj, ""), first), _line(call),
                                     fw_of.get(obj, "chi" if field in _CHI else "gin"), handler))
    return out.finalize()


# ===================================================================================== Java
_SPRING: Final = {"GetMapping": "GET", "PostMapping": "POST", "PutMapping": "PUT", "PatchMapping": "PATCH",
                  "DeleteMapping": "DELETE", "RequestMapping": "ANY"}


def _java_annotations(decl: Node) -> list[tuple[str, Node | None]]:
    mods = next((c for c in decl.named_children if c.type == "modifiers"), None)
    out: list[tuple[str, Node | None]] = []
    for a in mods.named_children if mods is not None else []:
        if a.type in ("annotation", "marker_annotation"):
            out.append((_t(_f(a, "name")), _f(a, "arguments")))
    return out


def _java_mapping(args: Node | None) -> tuple[list[str], str | None]:
    """(paths, method) from `("/x")`, `(value="/x")`, `(path={"/a","/b"}, method=RequestMethod.GET)`."""
    paths: list[str] = []
    method: str | None = None
    for a in args.named_children if args is not None else []:
        if a.type == "element_value_pair":
            k, v = _t(_f(a, "key")), _f(a, "value")
            if k in ("value", "path") and v is not None:
                paths += [p for p in ([_str_value(x) for x in v.named_children] if v.type ==
                          "element_value_array_initializer" else [_str_value(v)]) if p is not None]
            elif k == "method" and v is not None:
                method = _t(v).rsplit(".", 1)[-1].strip("{} ")
        elif _str_value(a) is not None:
            paths.append(_str_value(a) or "")
        elif a.type == "element_value_array_initializer":
            paths += [p for p in (_str_value(x) for x in a.named_children) if p is not None]
    return paths or [""], method


def parse_java(source: bytes) -> FileParse:
    root = parse_tree(source, "java")
    out = FileParse()
    pkg = ""
    for st in root.named_children:
        if st.type == "package_declaration":
            pkg = _t(next((c for c in st.named_children if c.type in ("scoped_identifier", "identifier")), None))
            out.namespace = pkg
        elif st.type == "import_declaration":
            target = _t(next((c for c in st.named_children if c.type in ("scoped_identifier", "identifier")), None))
            star = any(c.type == "asterisk" for c in st.named_children)
            out.imports.append(ImportRef(target + (".*" if star else ""), ("*",) if star else
                                         (target.rsplit(".", 1)[-1],), _line(st), "static"))

    def public(decl: Node) -> bool:
        mods = next((c for c in decl.named_children if c.type == "modifiers"), None)
        return mods is not None and re.search(r"\bpublic\b", _t(mods)) is not None

    kinds: dict[str, SymbolKind] = {"class_declaration": "class", "interface_declaration": "interface",
                                    "enum_declaration": "enum", "record_declaration": "record",
                                    "annotation_type_declaration": "interface"}

    def visit_type(decl: Node, outer: str | None) -> None:
        name = _t(_f(decl, "name"))
        qn = f"{outer}.{name}" if outer else (f"{pkg}.{name}" if pkg else name)
        out.symbols.append(CodeSymbol(name, kinds[decl.type], public(decl) or decl.type == "interface_declaration",
                                      _line(decl), _end(decl), _sig(decl), qn, outer))
        base_paths = [""]
        for an, args in _java_annotations(decl):
            if an == "RequestMapping":
                base_paths = _java_mapping(args)[0]
        body = _f(decl, "body")
        for m in body.named_children if body is not None else []:
            if m.type in kinds:
                visit_type(m, qn)
            elif m.type in ("method_declaration", "constructor_declaration"):
                mn = _t(_f(m, "name"))
                if m.type == "method_declaration":
                    out.symbols.append(CodeSymbol(mn, "method", public(m), _line(m), _end(m), _sig(m), f"{qn}.{mn}",
                                                  qn))
                for an, args in _java_annotations(m):
                    if an in _SPRING:
                        paths, meth = _java_mapping(args)
                        for bp in base_paths:
                            for p in paths:
                                out.routes.append(_route(meth or _SPRING[an], _join(bp, p), _line(m), "spring",
                                                         f"{name}.{mn}"))

    for top in root.named_children:
        if top.type in kinds:
            visit_type(top, None)
    return out.finalize()


# ===================================================================================== dispatch
_DISPATCH: Final[dict[str, Callable[[bytes, str], FileParse]]] = {
    "typescript": lambda s, p: parse_js(s, "typescript"),
    "tsx": lambda s, p: parse_js(s, "tsx"),
    "javascript": lambda s, p: parse_js(s, "javascript"),
    "python": lambda s, p: parse_python(s),
    "php": lambda s, p: parse_php(s, p),
    "go": lambda s, p: parse_go(s),
    "java": lambda s, p: parse_java(s),
}


def parse_source(source: bytes, language: str, path: str = "") -> FileParse:
    fn = _DISPATCH.get(language)
    return fn(source, path) if fn is not None else FileParse()
