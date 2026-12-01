"""Repository indexer (docs/04 §10): walk → language detection → tree-sitter symbols/imports/routes →
manifests/lockfiles → import resolution → module graph → components → endpoints.

Deterministic (sorted everywhere, content `digest`) and incremental by content hash: `previous` reuses the parse output
of unchanged files (`stats.parsed` / `stats.reused`).
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass, field, replace
from typing import Literal

from ..identity import normalize_repo_path
from .fs import RepoFs
from .ignore import IgnoreMatcher
from .language import PARSED_LANGUAGES, detect_language
from .manifests import (
    DeclaredDependency,
    Lockfile,
    Manifest,
    is_lock_file,
    is_manifest_file,
    parse_lockfile,
    parse_manifest,
    pinned_version,
)
from .parsers import ParserUnavailable, parse_source
from .types import CodeSymbol, ImportRef, RouteRef

INDEX_SCHEMA_VERSION = 2

TargetKind = Literal["internal", "external", "builtin", "unresolved"]


@dataclass(frozen=True)
class ImportTarget:
    kind: TargetKind
    path: str | None = None  # internal: file (or Go package dir)
    ecosystem: str | None = None  # external
    package: str | None = None  # external
    name: str | None = None  # builtin


@dataclass(frozen=True)
class ResolvedImport:
    ref: ImportRef
    target: ImportTarget


@dataclass
class FileRecord:
    path: str
    language: str
    hash: str
    size: int
    lines: int
    module: str
    component: str | None = None
    namespace: str | None = None
    symbols: list[CodeSymbol] = field(default_factory=list)
    imports: list[ResolvedImport] = field(default_factory=list)
    routes: list[RouteRef] = field(default_factory=list)


@dataclass
class ModuleRecord:
    path: str
    files: list[str]
    languages: list[str]
    exports: list[str]
    symbol_count: int
    depends_on: list[tuple[str, int]]
    external_packages: list[str]


@dataclass(frozen=True)
class ResolvedDependency:
    ecosystem: str
    name: str
    range: str
    scope: str
    version: str | None = None
    lockfile: str | None = None


@dataclass
class ComponentRecord:
    dir: str
    name: str
    manifests: list[str]
    ecosystems: list[str]
    version: str | None
    engines: dict[str, str]
    dependencies: list[ResolvedDependency]


@dataclass(frozen=True)
class Endpoint:
    route: RouteRef
    file: str
    service: str
    component: str | None = None


@dataclass
class IndexStats:
    files: int = 0
    parsed: int = 0
    reused: int = 0
    skipped: int = 0


@dataclass
class IndexResult:
    schema_version: int
    repo: str
    files: list[FileRecord]
    manifests: list[Manifest]
    lockfiles: list[Lockfile]
    components: list[ComponentRecord]
    modules: list[ModuleRecord]
    endpoints: list[Endpoint]
    skipped: list[tuple[str, str]]  # (path, reason: too_large | binary | unreadable | parser_unavailable)
    stats: IndexStats
    digest: str

    def to_json(self) -> str:
        """Canonical JSON (stats excluded) — used for determinism checks."""
        d = asdict(self)
        d.pop("stats")
        return json.dumps(d, sort_keys=True, default=str)


_NODE_BUILTINS = frozenset(["assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain", "events", "fs", "fs/promises", "http", "http2", "https", "inspector", "module", "net", "os", "path", "perf_hooks", "process", "punycode", "querystring", "readline", "repl", "stream", "string_decoder", "timers", "tls", "trace_events", "tty", "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib", "test"])
_PY_STDLIB = frozenset(["abc", "argparse", "array", "ast", "asyncio", "base64", "bisect", "collections", "concurrent", "contextlib", "copy", "csv", "dataclasses", "datetime", "decimal", "enum", "functools", "glob", "hashlib", "heapq", "hmac", "html", "http", "importlib", "inspect", "io", "itertools", "json", "logging", "math", "multiprocessing", "operator", "os", "pathlib", "pickle", "platform", "queue", "random", "re", "secrets", "shutil", "signal", "socket", "sqlite3", "ssl", "statistics", "string", "struct", "subprocess", "sys", "tempfile", "textwrap", "threading", "time", "tomllib", "traceback", "typing", "unittest", "urllib", "uuid", "warnings", "weakref", "xml", "zipfile", "__future__"])
_TS_EXTS = (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs")
_JS_LANGS = frozenset({"typescript", "tsx", "javascript"})


def _dir_of(p: str) -> str:
    return p.rsplit("/", 1)[0] if "/" in p else "."


def _join_rel(d: str, rel: str) -> str:
    return normalize_repo_path(rel if d == "." else f"{d}/{rel}")


def _under(path: str, d: str) -> bool:
    return d == "." or path == d or path.startswith(d + "/")


def _walk(fs: RepoFs, ignore: IgnoreMatcher) -> list[str]:
    files: list[str] = []

    def visit(d: str) -> None:
        try:
            entries = fs.list(d)
        except OSError:
            return
        if any(e.name == ".gitignore" and not e.is_dir for e in entries):
            try:
                ignore.add(d, fs.read_bytes(f"{d}/.gitignore" if d else ".gitignore").decode("utf-8", "replace"))
            except OSError:
                pass
        for e in sorted(entries, key=lambda x: x.name):
            p = f"{d}/{e.name}" if d else e.name
            if ignore.ignores(p, e.is_dir):
                continue
            if e.is_dir:
                visit(p)
            else:
                files.append(p)

    visit("")
    return sorted(files)


def lock_for(lockfiles: list[Lockfile], eco: str, d: str) -> Lockfile | None:
    cands = [lf for lf in lockfiles if lf.ecosystem == eco and _under(d, lf.dir)]
    return max(cands, key=lambda lf: len(lf.dir)) if cands else None


def _lock_direct(lock: Lockfile, d: str, name: str) -> str | None:
    if lock.importers:
        rel = d if lock.dir == "." else "." if d == lock.dir else d[len(lock.dir) + 1:]
        v = lock.importers.get(rel, {}).get(name)
        if v:
            return v
    if name in lock.direct:
        return lock.direct[name]
    vs = lock.packages.get(name) or (lock.packages.get(name.lower()) if lock.ecosystem == "pypi" else None)
    if lock.ecosystem == "pypi" and vs is None:
        norm = name.lower().replace("_", "-")
        vs = next((v for k, v in lock.packages.items() if k.lower().replace("_", "-") == norm), None)
    return vs[0] if vs and len(vs) == 1 else None


def index_repository(fs: RepoFs, repo: str, previous: IndexResult | None = None, service_name: str | None = None,
                     max_file_bytes: int = 1_000_000, extra_ignores: list[str] | None = None,
                     default_ignores: tuple[str, ...] | None = None) -> IndexResult:
    ignore = IgnoreMatcher() if default_ignores is None else IgnoreMatcher(default_ignores)
    if extra_ignores:
        ignore.add("", "\n".join(extra_ignores))
    paths = _walk(fs, ignore)
    prev = {f.path: f for f in previous.files} if previous and previous.schema_version == INDEX_SCHEMA_VERSION else {}

    files: list[FileRecord] = []
    manifests: list[Manifest] = []
    lockfiles: list[Lockfile] = []
    skipped: list[tuple[str, str]] = []
    stats = IndexStats()
    for path in paths:
        try:
            if fs.size(path) > max_file_bytes:
                skipped.append((path, "too_large"))
                continue
            raw = fs.read_bytes(path)
        except OSError:
            skipped.append((path, "unreadable"))
            continue
        if b"\x00" in raw:
            skipped.append((path, "binary"))
            continue
        text = raw.decode("utf-8", "replace")
        base = path.rsplit("/", 1)[-1]
        if is_manifest_file(base) and (m := parse_manifest(path, text)) is not None:
            manifests.append(m)
        if is_lock_file(base) and (lf := parse_lockfile(path, text)) is not None:
            lockfiles.append(lf)
        digest = hashlib.sha256(raw).hexdigest()
        lang = detect_language(path, text[:120])
        old = prev.get(path)
        rec = FileRecord(path, lang, digest, len(raw), text.count("\n") + 1 if text else 0, _dir_of(path))
        if old is not None and old.hash == digest and old.language == lang:
            rec.symbols, rec.routes, rec.namespace = list(old.symbols), list(old.routes), old.namespace
            rec.imports = [ResolvedImport(i.ref, ImportTarget("unresolved")) for i in old.imports]
            if lang in PARSED_LANGUAGES:
                stats.reused += 1
        elif lang in PARSED_LANGUAGES:
            try:
                p = parse_source(raw, lang, path)
            except ParserUnavailable:
                skipped.append((path, "parser_unavailable"))
            else:
                rec.symbols, rec.routes, rec.namespace = p.symbols, p.routes, p.namespace
                rec.imports = [ResolvedImport(i, ImportTarget("unresolved")) for i in p.imports]
                stats.parsed += 1
        files.append(rec)
    manifests.sort(key=lambda m: m.path)
    lockfiles.sort(key=lambda lf: lf.path)

    # ---- components (one per manifest directory)
    comp_dirs = sorted({m.dir for m in manifests})
    repo_name = [s for s in repo.removesuffix(".git").split("/") if s][-1] if repo.strip("/") else repo

    def owner_of(path: str) -> str | None:
        owners = [d for d in comp_dirs if _under(path, d)]
        return max(owners, key=len) if owners else None

    components: list[ComponentRecord] = []
    for d in comp_dirs:
        ms = [m for m in manifests if m.dir == d]
        name = next((m.package_name for m in ms if m.package_name), None) or (repo_name if d == "." else d.rsplit("/", 1)[-1])
        deps: list[ResolvedDependency] = []
        for m in ms:
            for dep in m.dependencies:
                deps.append(_resolve_dep(dep, lockfiles, d))
        deps.sort(key=lambda x: (x.ecosystem, x.name.lower(), x.scope))
        engines: dict[str, str] = {}
        for m in ms:
            engines.update(m.engines)
        components.append(ComponentRecord(d, name, [m.path for m in ms], sorted({m.ecosystem for m in ms}),
                                          next((m.version for m in ms if m.version), None), engines, deps))
    for f in files:
        f.component = owner_of(f.path)

    # ---- import resolution
    file_set = {f.path for f in files}
    ws_pkgs = {m.package_name: m.dir for m in manifests if m.ecosystem == "npm" and m.package_name}
    psr4 = sorted(((p, d) for m in manifests if m.kind == "composer.json" for p, d in m.autoload.items()),
                  key=lambda x: -len(x[0]))
    go_mods = [(m.package_name, m.dir, [x.name for x in m.dependencies]) for m in manifests
               if m.kind == "go.mod" and m.package_name]
    php_class_file: dict[str, str] = {}
    java_class_file: dict[str, str] = {}
    for f in files:
        for s in f.symbols:
            if s.parent is None and f.language == "php":
                php_class_file[s.qualified_name.lower()] = f.path
            if s.parent is None and f.language == "java":
                java_class_file[s.qualified_name] = f.path
    py_roots = list(dict.fromkeys([".", "src", *(x for m in manifests if m.ecosystem == "pypi"
                                                 for x in (m.dir, _join_rel(m.dir, "src")))]))
    go_dirs = {f.module for f in files if f.language == "go"}

    def try_files(cands: list[str]) -> str | None:
        return next((c for c in cands if c in file_set), None)

    def resolve(f: FileRecord, imp: ImportRef) -> ImportTarget:
        spec = imp.specifier
        if f.language in _JS_LANGS:
            if spec.startswith((".", "/")):
                base = normalize_repo_path(spec) if spec.startswith("/") else _join_rel(f.module, spec)
                stem = base
                for e in (".js", ".jsx", ".mjs", ".cjs"):
                    stem = stem.removesuffix(e)
                hit = try_files([base, *(stem + e for e in _TS_EXTS), *(f"{base}/index{e}" for e in _TS_EXTS)])
                return ImportTarget("internal", path=hit) if hit else ImportTarget("unresolved")
            bare = spec.removeprefix("node:")
            if spec.startswith("node:") or bare in _NODE_BUILTINS:
                return ImportTarget("builtin", name=bare)
            if spec[:2] in ("@/", "~/", "#/"):
                return ImportTarget("unresolved")  # tsconfig path alias
            pkg = "/".join(spec.split("/")[:2]) if spec.startswith("@") else spec.split("/")[0]
            if pkg in ws_pkgs:
                ws = ws_pkgs[pkg]
                sub = spec[len(pkg):].lstrip("/")
                cands = ([_join_rel(ws, sub) + e for e in _TS_EXTS] if sub else
                         [_join_rel(ws, s) + e for s in ("src/index", "index") for e in _TS_EXTS])
                return ImportTarget("internal", path=try_files(cands) or _join_rel(ws, "package.json"))
            return ImportTarget("external", ecosystem="npm", package=pkg)
        if f.language == "python":
            dots = len(spec) - len(spec.lstrip("."))
            rest = "/".join(x for x in spec[dots:].split(".") if x)

            def py(b: str) -> list[str]:
                return [f"{b}.py", f"{b}/__init__.py"]

            names = [n for n in imp.names if n != "*"]
            if dots:
                d = f.module
                for _ in range(dots - 1):
                    d = _dir_of(d)
                base = _join_rel(d, rest) if rest else d
                subs = [] if rest else [c for n in names for c in py(_join_rel(base, n))]
                hit = try_files([c for c in [*py(base), *subs] if c != ".py"])
                return ImportTarget("internal", path=hit) if hit else ImportTarget("unresolved")
            for root in py_roots:
                base = _join_rel(root, rest)
                hit = try_files([*py(base), *(c for n in names for c in py(_join_rel(base, n)))])
                if hit:
                    return ImportTarget("internal", path=hit)
            top = spec.split(".")[0]
            if top in _PY_STDLIB:
                return ImportTarget("builtin", name=top)
            return ImportTarget("external", ecosystem="pypi", package=top)
        if f.language == "php":
            if imp.kind == "include":
                hit = try_files([_join_rel(f.module, spec.lstrip("/")), normalize_repo_path(spec)])
                return ImportTarget("internal", path=hit) if hit else ImportTarget("unresolved")
            known = php_class_file.get(spec.lower())
            if known:
                return ImportTarget("internal", path=known)
            for prefix, d in psr4:
                if spec.startswith(prefix) or f"{spec}\\".startswith(prefix):
                    hit = try_files([_join_rel(d, spec[len(prefix):].replace("\\", "/") + ".php")])
                    if hit:
                        return ImportTarget("internal", path=hit)
            segs = spec.split("\\")
            return ImportTarget("external", ecosystem="composer", package="\\".join(segs[:2]).lower())
        if f.language == "go":
            for mod, d, reqs in go_mods:
                if spec == mod or spec.startswith(mod + "/"):
                    target = _join_rel(d, spec[len(mod):].lstrip("/") or ".")
                    return ImportTarget("internal", path=target) if target in go_dirs else ImportTarget("unresolved")
                req = max((r for r in reqs if spec == r or spec.startswith(r + "/")), key=len, default=None)
                if req:
                    return ImportTarget("external", ecosystem="go", package=req)
            if "." not in spec.split("/")[0]:
                return ImportTarget("builtin", name=spec)
            return ImportTarget("external", ecosystem="go", package=spec)
        if f.language == "java":
            cls = spec.removesuffix(".*")
            if cls in java_class_file:
                return ImportTarget("internal", path=java_class_file[cls])
            if spec.endswith(".*"):
                hit = next((p for q, p in sorted(java_class_file.items()) if q.startswith(cls + ".")), None)
                if hit:
                    return ImportTarget("internal", path=_dir_of(hit))
            if spec.startswith(("java.", "javax.", "jdk.")):
                return ImportTarget("builtin", name=spec)
            return ImportTarget("external", ecosystem="maven", package=".".join(spec.split(".")[:2]))
        return ImportTarget("unresolved")

    for f in files:
        f.imports = [ResolvedImport(i.ref, resolve(f, i.ref)) for i in f.imports]

    # ---- modules + module-level import graph
    by_module: dict[str, list[FileRecord]] = {}
    for f in files:
        by_module.setdefault(f.module, []).append(f)
    modules: list[ModuleRecord] = []
    for mpath in sorted(by_module):
        fs_ = by_module[mpath]
        deps_count: dict[str, int] = {}
        ext: set[str] = set()
        for f in fs_:
            for i in f.imports:
                t = i.target
                if t.kind == "internal" and t.path:
                    target = t.path if f.language == "go" or t.path not in file_set else _dir_of(t.path)
                    if target != mpath:
                        deps_count[target] = deps_count.get(target, 0) + 1
                elif t.kind == "external":
                    ext.add(f"{t.ecosystem}:{t.package}")
        exports = sorted({s.name for f in fs_ for s in f.symbols if s.exported and s.parent is None})
        modules.append(ModuleRecord(mpath, [f.path for f in fs_], sorted({f.language for f in fs_}), exports,
                                    sum(len(f.symbols) for f in fs_), sorted(deps_count.items()), sorted(ext)))

    # ---- endpoints
    comp_name = {c.dir: c.name for c in components}
    endpoints = [Endpoint(r, f.path, service_name or (comp_name[f.component] if f.component is not None else repo_name),
                          f.component) for f in files for r in f.routes]
    endpoints.sort(key=lambda e: (e.service, e.route.normalized_path, e.route.method, e.file, e.route.line))

    digest = hashlib.sha256(json.dumps({"v": INDEX_SCHEMA_VERSION, "repo": repo, "service": service_name,
                                        "files": [[f.path, f.hash] for f in files]}).encode()).hexdigest()
    stats.files, stats.skipped = len(files), len(skipped)
    return IndexResult(INDEX_SCHEMA_VERSION, repo, files, manifests, lockfiles, components, modules, endpoints, skipped,
                       stats, digest)


def _resolve_dep(dep: DeclaredDependency, lockfiles: list[Lockfile], d: str) -> ResolvedDependency:
    lock = lock_for(lockfiles, dep.ecosystem, d)
    version: str | None
    if dep.ecosystem == "go":
        version = dep.range
    else:
        version = _lock_direct(lock, d, dep.name) if lock else None
    version = version or pinned_version(dep.range)
    return ResolvedDependency(dep.ecosystem, dep.name, dep.range, dep.scope, version,
                              lock.path if lock and version and dep.ecosystem != "go" else None)


def with_service(result: IndexResult, service: str) -> IndexResult:
    """Re-key endpoints to an explicit service name (identity `svc:<service>|METHOD|/path`)."""
    return replace(result, endpoints=[replace(e, service=service) for e in result.endpoints])
