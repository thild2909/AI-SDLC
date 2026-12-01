"""`llms.txt` project map (EV11, docs/04 §10): compact deterministic entry point for the Context Engine."""
from __future__ import annotations

from .indexer import IndexResult


def generate_project_map(r: IndexResult, max_modules: int = 60, max_exports: int = 8, max_endpoints: int = 50,
                         max_deps: int = 40) -> str:
    lang_count: dict[str, int] = {}
    for f in r.files:
        if f.symbols or f.imports:
            lang_count[f.language] = lang_count.get(f.language, 0) + 1
    langs = [f"{lang} ({n})" for lang, n in sorted(lang_count.items(), key=lambda x: (-x[1], x[0]))]
    n_sym = sum(len(f.symbols) for f in r.files)
    name = next((c.name for c in r.components if c.dir == "."), r.repo)
    out = [f"# {name}", "",
           f"> Repository {r.repo}: {len(r.files)} files, {len(r.modules)} modules, {n_sym} symbols, "
           f"{len(r.endpoints)} HTTP endpoints. Languages: {', '.join(langs) or 'n/a'}. Index digest {r.digest[:12]}.",
           ""]
    if r.components:
        out += ["## Components", ""]
        for c in r.components:
            engines = ", ".join(f"{k} {v}" for k, v in c.engines.items())
            out.append(f"- [{c.name}]({'./' if c.dir == '.' else c.dir + '/'}): {'+'.join(c.ecosystems)}"
                       f"{f' v{c.version}' if c.version else ''}; {len(c.dependencies)} dependencies"
                       f"{f'; requires {engines}' if engines else ''}; manifests {', '.join(c.manifests)}")
        out.append("")
    mods = sorted([m for m in r.modules if m.symbol_count > 0 or m.depends_on],
                  key=lambda m: (-m.symbol_count, m.path))[:max_modules]
    mods.sort(key=lambda m: m.path)
    if mods:
        out += ["## Modules", ""]
        for m in mods:
            ex = m.exports[:max_exports]
            more = f" (+{len(m.exports) - len(ex)})" if len(m.exports) > len(ex) else ""
            deps = ", ".join(d for d, _ in m.depends_on)
            line = f"- [{m.path}]({'./' if m.path == '.' else m.path + '/'}): {len(m.files)} files ({', '.join(m.languages)})"
            if ex:
                line += f"; exports {', '.join(ex)}{more}"
            if deps:
                line += f"; imports {deps}"
            out.append(line)
        hidden = len(r.modules) - len(mods)
        if hidden > 0:
            out.append(f"- … {hidden} more modules omitted")
        out.append("")
    if r.endpoints:
        out += ["## API endpoints", ""]
        for e in r.endpoints[:max_endpoints]:
            out.append(f"- [{e.route.method} {e.route.path}]({e.file}#L{e.route.line}): {e.route.framework}"
                       f"{f' → {e.route.handler}' if e.route.handler else ''}")
        if len(r.endpoints) > max_endpoints:
            out.append(f"- … {len(r.endpoints) - max_endpoints} more endpoints omitted")
        out.append("")
    deps_all = sorted({f"{d.ecosystem}:{d.name}@{d.version or d.range}" for c in r.components for d in c.dependencies
                       if d.scope == "prod"})
    if deps_all:
        out += ["## Key dependencies", ""]
        out += [f"- {d}" for d in deps_all[:max_deps]]
        if len(deps_all) > max_deps:
            out.append(f"- … {len(deps_all) - max_deps} more")
        out.append("")
    return "\n".join(out).rstrip("\n") + "\n"
