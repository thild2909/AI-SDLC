"""Value types produced by the parsers (symbols, imports, routes)."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

SymbolKind = Literal["function", "class", "interface", "type", "enum", "variable", "constant", "method", "namespace",
                     "struct", "trait", "record"]
ImportKind = Literal["static", "side_effect", "dynamic", "require", "reexport", "use", "include"]
Framework = Literal["express", "fastify", "nestjs", "laravel", "fastapi", "flask", "nethttp", "gin", "chi", "echo",
                    "spring"]


@dataclass(frozen=True)
class CodeSymbol:
    name: str
    kind: SymbolKind
    exported: bool
    line: int  # 1-based inclusive range of the declaration (symbol-level snippet)
    end_line: int
    signature: str
    qualified_name: str
    parent: str | None = None


@dataclass(frozen=True)
class ImportRef:
    specifier: str
    names: tuple[str, ...]
    line: int
    kind: ImportKind
    type_only: bool = False


@dataclass(frozen=True)
class RouteRef:
    method: str
    path: str
    normalized_path: str
    line: int
    framework: Framework
    handler: str | None = None


@dataclass
class FileParse:
    symbols: list[CodeSymbol] = field(default_factory=list)
    imports: list[ImportRef] = field(default_factory=list)
    routes: list[RouteRef] = field(default_factory=list)
    namespace: str | None = None

    def finalize(self) -> FileParse:
        self.symbols.sort(key=lambda s: (s.line, s.qualified_name))
        self.imports.sort(key=lambda i: (i.line, i.specifier, i.kind))
        seen: set[tuple[str, str, int]] = set()
        routes: list[RouteRef] = []
        for r in sorted(self.routes, key=lambda r: (r.line, r.path, r.method)):
            k = (r.method, r.normalized_path, r.line)
            if k not in seen:
                seen.add(k)
                routes.append(r)
        self.routes = routes
        return self
