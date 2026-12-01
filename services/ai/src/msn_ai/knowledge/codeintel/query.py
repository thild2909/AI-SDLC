"""Read-side queries over an IndexResult: symbol lookup (failure attribution `symbol_exists`), lockfile versions
(`lockfile_version`), module import graph, reverse module dependencies, symbol-level snippets."""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from functools import cmp_to_key

from .fs import RepoFs
from .indexer import FileRecord, IndexResult, lock_for
from .manifests import compare_versions
from .types import CodeSymbol


@dataclass(frozen=True)
class SymbolHit:
    symbol: CodeSymbol
    file: str
    language: str


@dataclass(frozen=True)
class CodeSnippet:
    path: str
    start_line: int
    end_line: int
    text: str
    language: str
    symbol: str | None
    version: str
    score: float


class CodeIndex:
    def __init__(self, result: IndexResult) -> None:
        self.result = result
        self._by_name: dict[str, list[SymbolHit]] = {}
        self._files = {f.path: f for f in result.files}
        for f in result.files:
            for s in f.symbols:
                keys = {s.name, s.qualified_name, s.qualified_name.lower()}
                if s.parent:
                    short_parent = s.parent.replace("::", ".").split("\\")[-1].split(".")[-1]
                    keys |= {f"{s.parent}.{s.name}", f"{s.parent}::{s.name}", f"{short_parent}.{s.name}",
                             f"{short_parent}::{s.name}"}
                if f.language == "php":
                    keys.add(s.qualified_name.split("\\")[-1])
                if f.language == "go" and "." in s.qualified_name:
                    keys.add(s.qualified_name.split(".", 1)[1])  # Recv.Method without package
                for k in keys:
                    self._by_name.setdefault(k, []).append(SymbolHit(s, f.path, f.language))

    def find_symbols(self, name: str, kinds: Sequence[str] | None = None, exported_only: bool = False,
                     language: str | None = None) -> list[SymbolHit]:
        """By simple name, `Class.method`, `Class::method`, PHP FQN (`App\\Models\\User`) or Go `pkg.Func`."""
        q = name.strip().lstrip("\\")
        hits = self._by_name.get(q, []) + (self._by_name.get(q.lower(), []) if "\\" in q else [])
        seen: set[tuple[str, int, str]] = set()
        out: list[SymbolHit] = []
        for h in hits:
            if kinds and h.symbol.kind not in kinds:
                continue
            if exported_only and not h.symbol.exported:
                continue
            if language and h.language != language:
                continue
            k = (h.file, h.symbol.line, h.symbol.qualified_name)
            if k not in seen:
                seen.add(k)
                out.append(h)
        return sorted(out, key=lambda h: (h.file, h.symbol.line))

    def symbol_exists(self, name: str, kinds: Sequence[str] | None = None, exported_only: bool = False) -> bool:
        """Failure attribution (DEPENDENCY_API vs CODE_COMPILE): does the referenced symbol exist in the repo?"""
        return bool(self.find_symbols(name, kinds, exported_only))

    def package_declared(self, pkg: str, ecosystem: str | None = None) -> tuple[bool, str | None]:
        ecos = [ecosystem] if ecosystem else ["npm", "composer", "pypi", "go"]
        for c in self.result.components:
            for d in c.dependencies:
                if d.ecosystem in ecos and _same_pkg(d.ecosystem, d.name, pkg):
                    return True, d.version
        for lf in self.result.lockfiles:
            if lf.ecosystem in ecos and (pkg in lf.direct or pkg in lf.packages):
                return True, lf.direct.get(pkg) or (lf.packages.get(pkg) or [""])[-1] or None
        return False, None

    def lockfile_version(self, pkg: str, ecosystem: str | None = None, dir: str = ".") -> str | None:
        """Resolved version from the lockfile nearest to `dir`: direct/importer entry, then the single (or highest)
        resolved version; falls back to a pinned manifest range."""
        ecos = [ecosystem] if ecosystem else ["npm", "composer", "pypi", "go"]
        for eco in ecos:
            comps = sorted((c for c in self.result.components
                            if dir == c.dir or c.dir == "." or dir.startswith(c.dir + "/")), key=lambda c: -len(c.dir))
            for c in comps:
                d = next((x for x in c.dependencies if x.ecosystem == eco and _same_pkg(eco, x.name, pkg)
                          and x.version), None)
                if d is not None:
                    return d.version
            lock = lock_for(self.result.lockfiles, eco, dir)
            if lock is not None:
                name = pkg.lower() if eco == "composer" else pkg
                if name in lock.direct:
                    return lock.direct[name]
                vs = lock.packages.get(name)
                if vs:
                    return sorted(vs, key=cmp_to_key(compare_versions))[-1]
        return None

    def module_graph(self) -> tuple[list[str], list[tuple[str, str, int]]]:
        nodes = [m.path for m in self.result.modules]
        edges = [(m.path, to, n) for m in self.result.modules for to, n in m.depends_on]
        return nodes, edges

    def dependents_of_module(self, module: str, depth: int = 1) -> list[tuple[str, int]]:
        rev: dict[str, list[str]] = {}
        for frm, to, _ in self.module_graph()[1]:
            rev.setdefault(to, []).append(frm)
        best = {module: 0}
        frontier = [module]
        for d in range(1, depth + 1):
            nxt = []
            for m in frontier:
                for p in rev.get(m, []):
                    if p not in best:
                        best[p] = d
                        nxt.append(p)
            frontier = nxt
        return sorted(((m, d) for m, d in best.items() if m != module), key=lambda x: (x[1], x[0]))

    def file(self, path: str) -> FileRecord | None:
        return self._files.get(path)

    def snippets(self, fs: RepoFs, symbols: Sequence[str] = (), paths: Sequence[str] = (),
                 whole_file_max_lines: int = 80) -> list[CodeSnippet]:
        """Symbol-level snippets for the Context Engine code slot; long files become outlines."""
        out: list[CodeSnippet] = []
        seen: set[tuple[str, int, int]] = set()
        cache: dict[str, list[str]] = {}

        def lines(p: str) -> list[str]:
            if p not in cache:
                cache[p] = fs.read_bytes(p).decode("utf-8", "replace").split("\n")
            return cache[p]

        def push(s: CodeSnippet) -> None:
            k = (s.path, s.start_line, s.end_line)
            if k not in seen:
                seen.add(k)
                out.append(s)

        for name in sorted(symbols):
            for h in self.find_symbols(name):
                fr = self._files[h.file]
                push(CodeSnippet(h.file, h.symbol.line, h.symbol.end_line,
                                 "\n".join(lines(h.file)[h.symbol.line - 1:h.symbol.end_line]), h.language,
                                 h.symbol.qualified_name, fr.hash, 1.0))
        for p in sorted(paths):
            f = self._files.get(p)
            if f is None:
                continue
            ls = lines(p)
            if len(ls) <= whole_file_max_lines:
                push(CodeSnippet(p, 1, len(ls), "\n".join(ls), f.language, None, f.hash, 0.8))
            else:
                outline = [f"{s.line:5d}: {s.signature}" for s in f.symbols if s.parent is None or s.exported]
                push(CodeSnippet(p, 1, len(ls), f"// outline of {p} ({len(ls)} lines)\n" + "\n".join(outline),
                                 f.language, "<outline>", f.hash, 0.6))
        return out


def _same_pkg(eco: str, a: str, b: str) -> bool:
    if eco == "pypi":
        return a.lower().replace("_", "-").replace(".", "-") == b.lower().replace("_", "-").replace(".", "-")
    if eco in ("npm", "composer"):
        return a.lower() == b.lower()
    return a == b
