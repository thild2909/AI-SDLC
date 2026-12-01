"""Dependency manifests + lockfiles (docs/04 §10): npm (package.json, pnpm-lock.yaml, package-lock.json),
composer (composer.json / composer.lock), PyPI (requirements*.txt, pyproject.toml PEP 621 + poetry, poetry.lock, uv.lock),
Go (go.mod). TOML via stdlib `tomllib`, YAML via PyYAML (data only, never behaviour)."""
from __future__ import annotations

import json
import re
import tomllib
from dataclasses import dataclass, field
from typing import Any, Literal

import yaml

Ecosystem = Literal["npm", "composer", "pypi", "go"]
DependencyScope = Literal["prod", "dev", "peer", "optional"]


@dataclass(frozen=True)
class DeclaredDependency:
    ecosystem: Ecosystem
    name: str
    range: str
    scope: DependencyScope


@dataclass
class Manifest:
    path: str
    dir: str
    ecosystem: Ecosystem
    kind: str
    package_name: str | None = None
    version: str | None = None
    dependencies: list[DeclaredDependency] = field(default_factory=list)
    engines: dict[str, str] = field(default_factory=dict)
    autoload: dict[str, str] = field(default_factory=dict)  # composer psr-4 prefix → dir; go module → dir


@dataclass
class Lockfile:
    path: str
    dir: str
    ecosystem: Ecosystem
    kind: str
    direct: dict[str, str] = field(default_factory=dict)
    importers: dict[str, dict[str, str]] = field(default_factory=dict)
    packages: dict[str, list[str]] = field(default_factory=dict)


_MANIFESTS = frozenset({"package.json", "composer.json", "pyproject.toml", "go.mod"})
_LOCKS = frozenset({"pnpm-lock.yaml", "package-lock.json", "composer.lock", "poetry.lock", "uv.lock"})


def is_manifest_file(base: str) -> bool:
    return base in _MANIFESTS or re.fullmatch(r"requirements([-_.][\w.-]*)?\.txt", base) is not None


def is_lock_file(base: str) -> bool:
    return base in _LOCKS


def _dir(path: str) -> str:
    return path.rsplit("/", 1)[0] if "/" in path else "."


def _sort(deps: list[DeclaredDependency]) -> list[DeclaredDependency]:
    return sorted(deps, key=lambda d: (d.name.lower(), d.name, d.scope))


def _json(text: str) -> dict[str, Any] | None:
    try:
        v = json.loads(text)
    except ValueError:
        return None
    return v if isinstance(v, dict) else None


def _str_map(v: Any) -> dict[str, str]:
    return {k: x for k, x in v.items() if isinstance(x, str)} if isinstance(v, dict) else {}


def parse_package_json(path: str, text: str) -> Manifest | None:
    j = _json(text)
    if j is None:
        return None
    scopes: tuple[tuple[str, DependencyScope], ...] = (("dependencies", "prod"), ("devDependencies", "dev"),
                                                        ("peerDependencies", "peer"), ("optionalDependencies", "optional"))
    deps = [DeclaredDependency("npm", n, r, scope)
            for fld, scope in scopes
            for n, r in _str_map(j.get(fld)).items()]
    return Manifest(path, _dir(path), "npm", "package.json",
                    j.get("name") if isinstance(j.get("name"), str) else None,
                    j.get("version") if isinstance(j.get("version"), str) else None,
                    _sort(deps), _str_map(j.get("engines")))


def parse_composer_json(path: str, text: str) -> Manifest | None:
    j = _json(text)
    if j is None:
        return None
    deps: list[DeclaredDependency] = []
    engines: dict[str, str] = {}
    for fld, scope in (("require", "prod"), ("require-dev", "dev")):
        for name, rng in _str_map(j.get(fld)).items():
            if name == "php" or name.startswith(("ext-", "lib-")):
                engines[name] = rng
            else:
                deps.append(DeclaredDependency("composer", name.lower(), rng, scope))  # type: ignore[arg-type]
    base = _dir(path)
    autoload: dict[str, str] = {}
    psr4 = (j.get("autoload") or {}).get("psr-4") if isinstance(j.get("autoload"), dict) else None
    for prefix, d in (psr4 or {}).items():
        d0 = d[0] if isinstance(d, list) and d else d
        if isinstance(d0, str):
            autoload[prefix] = d0.rstrip("/") if base == "." else f"{base}/{d0.rstrip('/')}"
    return Manifest(path, base, "composer", "composer.json",
                    j.get("name") if isinstance(j.get("name"), str) else None,
                    j.get("version") if isinstance(j.get("version"), str) else None, _sort(deps), engines, autoload)


def _requirement(line: str) -> tuple[str, str] | None:
    m = re.match(r"^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*(.*)$", line.split(";")[0].strip())
    if not m:
        return None
    rng = re.sub(r"^\((.*)\)$", r"\1", re.sub(r"\s+", "", m.group(3) or ""))
    return m.group(1), rng or "*"


def parse_requirements_txt(path: str, text: str) -> Manifest:
    scope: DependencyScope = "dev" if re.search(r"dev|test", path.rsplit("/", 1)[-1], re.IGNORECASE) else "prod"
    deps: list[DeclaredDependency] = []
    for raw in re.sub(r"\\\r?\n", " ", text).splitlines():
        line = re.sub(r"(^|\s)#.*$", "", raw).strip()
        if not line or line.startswith("-") or re.match(r"^[a-z+]+://", line, re.IGNORECASE):
            continue
        r = _requirement(line)
        if r:
            deps.append(DeclaredDependency("pypi", r[0], r[1], scope))
    return Manifest(path, _dir(path), "pypi", "requirements.txt", dependencies=_sort(deps))


def parse_pyproject(path: str, text: str) -> Manifest | None:
    try:
        t = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return None
    project = t.get("project") or {}
    poetry = (t.get("tool") or {}).get("poetry") or {}
    deps: list[DeclaredDependency] = []
    for d in project.get("dependencies") or []:
        r = _requirement(d)
        if r:
            deps.append(DeclaredDependency("pypi", r[0], r[1], "prod"))
    for group, lst in (project.get("optional-dependencies") or {}).items():
        for d in lst or []:
            r = _requirement(d)
            if r:
                deps.append(DeclaredDependency("pypi", r[0], r[1], "dev" if re.search(r"dev|test", group, re.IGNORECASE)
                                               else "optional"))
    for group, lst in (t.get("dependency-groups") or {}).items():
        for d in lst or []:
            r = _requirement(d) if isinstance(d, str) else None
            if r:
                deps.append(DeclaredDependency("pypi", r[0], r[1], "dev"))
    engines: dict[str, str] = {}
    if isinstance(project.get("requires-python"), str):
        engines["python"] = project["requires-python"]
    sections: list[tuple[dict[str, Any], DependencyScope]] = [
        (poetry.get("dependencies") or {}, "prod"), (poetry.get("dev-dependencies") or {}, "dev"),
        (((poetry.get("group") or {}).get("dev") or {}).get("dependencies") or {}, "dev")]
    for sec, scope in sections:
        for name, spec in sec.items():
            rng = spec if isinstance(spec, str) else str(spec.get("version", "*")) if isinstance(spec, dict) else "*"
            if name == "python":
                engines["python"] = rng
            else:
                deps.append(DeclaredDependency("pypi", name, rng, scope))
    pname = project.get("name") or poetry.get("name")
    version = project.get("version") or poetry.get("version")
    return Manifest(path, _dir(path), "pypi", "pyproject.toml", pname if isinstance(pname, str) else None,
                    version if isinstance(version, str) else None, _sort(deps), engines)


def parse_go_mod(path: str, text: str) -> Manifest:
    clean = re.sub(r"//(?! indirect).*$", "", text, flags=re.MULTILINE)
    mod = re.search(r"^module\s+(\S+)", clean, re.MULTILINE)
    gov = re.search(r"^go\s+(\S+)", clean, re.MULTILINE)
    deps: list[DeclaredDependency] = []

    def add(line: str) -> None:
        m = re.match(r"^\s*(\S+)\s+(v\S+)(\s*//\s*indirect)?", line)
        if m:
            deps.append(DeclaredDependency("go", m.group(1), m.group(2), "optional" if m.group(3) else "prod"))

    for blk in re.finditer(r"^require\s*\(([\s\S]*?)^\)", clean, re.MULTILINE):
        for ln in blk.group(1).splitlines():
            add(ln)
    for one in re.finditer(r"^require\s+([^(\s][^\n]*)$", clean, re.MULTILINE):
        add(one.group(1))
    m = mod.group(1) if mod else None
    return Manifest(path, _dir(path), "go", "go.mod", m, None, _sort(deps), {"go": gov.group(1)} if gov else {},
                    {m: _dir(path)} if m else {})


def parse_manifest(path: str, text: str) -> Manifest | None:
    base = path.rsplit("/", 1)[-1]
    match base:
        case "package.json":
            return parse_package_json(path, text)
        case "composer.json":
            return parse_composer_json(path, text)
        case "pyproject.toml":
            return parse_pyproject(path, text)
        case "go.mod":
            return parse_go_mod(path, text)
    return parse_requirements_txt(path, text) if is_manifest_file(base) else None


# ------------------------------------------------------------------ lockfiles
def _add(pk: dict[str, list[str]], name: str, version: str) -> None:
    lst = pk.setdefault(name, [])
    if version not in lst:
        lst.append(version)
        lst.sort()


def _strip_peers(v: str) -> str:
    return re.sub(r"_.*$", "", re.sub(r"\(.*$", "", v))


def parse_pnpm_lock(path: str, text: str) -> Lockfile | None:
    try:
        y = yaml.safe_load(text) or {}
    except yaml.YAMLError:
        return None
    if not isinstance(y, dict):
        return None
    lock = Lockfile(path, _dir(path), "npm", "pnpm-lock.yaml")

    def read(section: Any, into: dict[str, str]) -> None:
        for name, v in (section or {}).items():
            ver: Any = v if isinstance(v, str) else v.get("version") if isinstance(v, dict) else None
            if isinstance(ver, str) and not ver.startswith(("link:", "workspace:")):
                into[name] = _strip_peers(ver)

    for d, imp in (y.get("importers") or {".": y}).items():
        into: dict[str, str] = {}
        for fld in ("dependencies", "devDependencies", "optionalDependencies"):
            read((imp or {}).get(fld), into)
        lock.importers[str(d)] = into
    lock.direct = dict(lock.importers.get(".", {}))
    for key in (y.get("packages") or {}):
        k = str(key).lstrip("/")
        m = re.match(r"^(@?[^@/]+(?:/[^@/]+)?)@([^(]+)", k) or re.match(r"^(@?[^/]+(?:/[^/]+)?)/(\d[^/(]*)", k)
        if m:
            _add(lock.packages, m.group(1), _strip_peers(m.group(2)))
    return lock


def parse_package_lock(path: str, text: str) -> Lockfile | None:
    j = _json(text)
    if j is None:
        return None
    lock = Lockfile(path, _dir(path), "npm", "package-lock.json")
    pk = j.get("packages")
    if isinstance(pk, dict):
        root = pk.get("") or {}
        declared = set(_str_map(root.get("dependencies"))) | set(_str_map(root.get("devDependencies"))) | set(
            _str_map(root.get("optionalDependencies")))
        for key, v in pk.items():
            if not key or not isinstance(v, dict) or not isinstance(v.get("version"), str):
                continue
            name = key[key.rfind("node_modules/") + len("node_modules/"):]
            _add(lock.packages, name, v["version"])
            if key == f"node_modules/{name}" and name in declared:
                lock.direct[name] = v["version"]
    else:
        def walk(deps: Any, top: bool) -> None:
            for name, v in (deps or {}).items():
                if isinstance(v, dict) and isinstance(v.get("version"), str):
                    _add(lock.packages, name, v["version"])
                    if top:
                        lock.direct[name] = v["version"]
                    walk(v.get("dependencies"), False)
        walk(j.get("dependencies"), True)
    return lock


def parse_composer_lock(path: str, text: str) -> Lockfile | None:
    j = _json(text)
    if j is None:
        return None
    lock = Lockfile(path, _dir(path), "composer", "composer.lock")
    for fld in ("packages", "packages-dev"):
        for p in j.get(fld) or []:
            if isinstance(p, dict) and isinstance(p.get("name"), str) and isinstance(p.get("version"), str):
                v = re.sub(r"^v(?=\d)", "", p["version"])
                _add(lock.packages, p["name"].lower(), v)
                lock.direct[p["name"].lower()] = v  # composer.lock is flat: every locked package is addressable
    return lock


def parse_toml_lock(path: str, text: str, kind: str) -> Lockfile | None:
    try:
        t = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return None
    lock = Lockfile(path, _dir(path), "pypi", kind)
    for p in t.get("package") or []:
        if isinstance(p, dict) and isinstance(p.get("name"), str) and isinstance(p.get("version"), str):
            _add(lock.packages, p["name"], p["version"])
            lock.direct[p["name"]] = p["version"]
    return lock


def parse_lockfile(path: str, text: str) -> Lockfile | None:
    base = path.rsplit("/", 1)[-1]
    match base:
        case "pnpm-lock.yaml":
            return parse_pnpm_lock(path, text)
        case "package-lock.json":
            return parse_package_lock(path, text)
        case "composer.lock":
            return parse_composer_lock(path, text)
        case "poetry.lock" | "uv.lock":
            return parse_toml_lock(path, text, base)
    return None


def pinned_version(rng: str) -> str | None:
    """Exact version of a pinned range (`==1.2.3`, `1.2.3`, `v1.2.3`); None for real ranges."""
    m = re.fullmatch(r"(?:==|=)?\s*v?(\d+(?:\.\d+)*(?:[-+][\w.]+)?)", rng.strip())
    return m.group(1) if m else None


def compare_versions(a: str, b: str) -> int:
    pa, pb = re.split(r"[.+-]", a.lstrip("v")), re.split(r"[.+-]", b.lstrip("v"))
    for i in range(max(len(pa), len(pb))):
        if i >= len(pa):
            return -1
        if i >= len(pb):
            return 1
        x, y = pa[i], pb[i]
        if x.isdigit() and y.isdigit():
            if int(x) != int(y):
                return int(x) - int(y)
        elif x != y:
            return -1 if x < y else 1
    return 0
