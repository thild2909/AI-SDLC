"""SCA (software composition analysis) over the change, fully offline.

Dependency declarations added by the diff (package.json, package-lock.json, pnpm-lock.yaml, yarn.lock,
requirements*.txt, pyproject.toml, poetry.lock / uv.lock, go.mod / go.sum, Cargo.toml / Cargo.lock) are matched
against the advisory list committed in `data/advisories/<ID>.json` (schema `data/schema/advisory.schema.json`,
generated from `Advisory`). No network: the list is a reviewed snapshot; its newest `published` date is the rule-set
version recorded on the evidence.

A declared RANGE (`^4.17.0`, `>=1.0`) is checked at its lower bound (the oldest version the range admits).
"""
from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .types import DiffFile, Finding, SecurityCheck

Ecosystem = Literal["npm", "pypi", "go", "cargo"]
SCHEMA = "advisory"
SUBDIR = "advisories"


class AffectedRange(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    introduced: str = Field(default="0", description="first affected version (inclusive); 0 = all earlier")
    fixed: str | None = Field(default=None, description="first fixed version (exclusive upper bound)")
    last_affected: str | None = Field(default=None, description="last affected version (inclusive) when no fix exists")

    @model_validator(mode="after")
    def _one_upper(self) -> AffectedRange:
        if self.fixed and self.last_affected:
            raise ValueError("use either fixed or last_affected")
        return self


class Advisory(BaseModel):
    """One security advisory of the offline list (OSV-like)."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    id: str = Field(pattern=r"^[A-Z]+-[A-Za-z0-9-]+$", description="advisory id (GHSA-…, CVE-…); equals the file name")
    ecosystem: Ecosystem
    package: str = Field(min_length=1)
    ranges: list[AffectedRange] = Field(min_length=1)
    severity: Literal["critical", "high", "medium", "low"]
    summary: str = Field(min_length=1)
    aliases: list[str] = Field(default_factory=list)
    references: list[str] = Field(default_factory=list)
    published: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")


def load_advisories(root: Path | None = None) -> tuple[Advisory, ...]:
    from msn_ai.core.data import load_records
    return load_records(SUBDIR, Advisory, SCHEMA, lambda a: a.id, root)


@lru_cache(maxsize=1)
def default_advisories() -> tuple[Advisory, ...]:
    return load_advisories()


# ---------------------------------------------------------------- versions
_PART = re.compile(r"\d+|[A-Za-z]+")


def _key(v: str) -> tuple[tuple[int, int | str], ...]:
    """Tolerant semver / PEP 440-ish ordering: numeric parts numerically; a pre-release tag sorts before release."""
    v = v.strip().lstrip("vV=").split("+", 1)[0]
    main, _, pre = v.partition("-")
    m = re.match(r"^([\d.]+)([A-Za-z].*)?$", main)
    if m and m.group(2):  # 1.0rc1 / 2.0.0a1
        main, pre = m.group(1), m.group(2)
    nums = [int(x) for x in main.split(".") if x.isdigit()]
    while len(nums) < 4:
        nums.append(0)
    out: list[tuple[int, int | str]] = [(0, n) for n in nums[:6]]
    out.append((1, 0) if not pre else (0, 0))  # release > pre-release
    for p in _PART.findall(pre):
        out.append((0, int(p)) if p.isdigit() else (1, p.lower()))  # type: ignore[arg-type]
    return tuple(out)


def cmp(a: str, b: str) -> int:
    ka, kb = _key(a), _key(b)
    return (ka > kb) - (ka < kb)


def affected(a: Advisory, version: str) -> bool:
    for r in a.ranges:
        if r.introduced not in ("0", "") and cmp(version, r.introduced) < 0:
            continue
        if r.fixed and cmp(version, r.fixed) >= 0:
            continue
        if r.last_affected and cmp(version, r.last_affected) > 0:
            continue
        return True
    return False


# ---------------------------------------------------------------- manifests
@dataclass(frozen=True)
class Dependency:
    ecosystem: Ecosystem
    name: str
    version: str
    file: str
    line: int
    declared: str


_VERSION = re.compile(r"\d+(?:\.\d+){0,3}(?:[-.]?[0-9A-Za-z.]+)?")


def _lower_bound(spec: str) -> str | None:
    s = spec.strip().strip("'\"")
    if not s or s in ("*", "latest") or s.startswith(("file:", "link:", "workspace:", "git", "http", "npm:")):
        return None
    for part in re.split(r"\s*(?:\|\||,)\s*", s):
        part = part.strip()
        if part.startswith(("<", "!=")):
            continue
        m = _VERSION.search(part)
        if m:
            return m.group(0)
    return None


def _manifest_kind(path: str) -> str | None:
    name = path.rsplit("/", 1)[-1].lower()
    if name == "package.json":
        return "npm-manifest"
    if name in ("package-lock.json", "npm-shrinkwrap.json"):
        return "npm-lock"
    if name == "pnpm-lock.yaml":
        return "pnpm-lock"
    if name == "yarn.lock":
        return "yarn-lock"
    if re.match(r"^requirements[\w.-]*\.(txt|in)$", name):
        return "requirements"
    if name == "pyproject.toml":
        return "pyproject"
    if name in ("poetry.lock", "uv.lock", "pdm.lock"):
        return "py-lock"
    if name in ("go.mod", "go.sum"):
        return "go"
    if name == "cargo.toml":
        return "cargo-manifest"
    if name == "cargo.lock":
        return "cargo-lock"
    return None


_NPM_DEP = re.compile(r'^\s*"(@?[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)?)"\s*:\s*"([^"]+)"')
_NPM_NON_DEPS = {"name", "version", "description", "main", "module", "types", "license", "node", "npm", "pnpm", "type", "author",
                 "homepage", "private", "packageManager", "test", "build", "start", "dev", "lint", "typecheck", "resolved", "integrity"}
_LOCK_KEY = re.compile(r'^\s*"(?:node_modules/)+(@?[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)?)"\s*:\s*\{')
_LOCK_VER = re.compile(r'^\s*"version"\s*:\s*"([^"]+)"')
_PNPM = re.compile(r"^\s*['\"]?/?(@?[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)?)@(\d[^:('\"]*)")
_YARN_KEY = re.compile(r'^"?(@?[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)?)@[^:]*:\s*$')
_YARN_VER = re.compile(r'^\s+version:?\s+"?([^"\s]+)"?')
_REQ = re.compile(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(==|>=|~=|===)\s*([^\s;#,]+)")
_PYPROJECT_STR = re.compile(r"""['"]([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(==|>=|~=)\s*([^'",;\s]+)""")
_TOML_KV = re.compile(r'^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*(?:"([^"]+)"|\{[^}]*version\s*=\s*"([^"]+)")')
_TOML_NAME = re.compile(r'^\s*name\s*=\s*"([^"]+)"')
_TOML_VERSION = re.compile(r'^\s*version\s*=\s*"([^"]+)"')
_GO = re.compile(r"^\s*(?:require\s+)?([a-z0-9.-]+\.[a-z]{2,}/[^\s]+)\s+(v\d[^\s]*?)(?:/go\.mod)?(?:\s|$)")


def extract_dependencies(f: DiffFile) -> list[Dependency]:
    """Dependencies declared on ADDED lines of a manifest/lockfile (context lines give the lockfile key of an added version)."""
    kind = _manifest_kind(f.path)
    if kind is None or f.status == "deleted":
        return []
    out: list[Dependency] = []
    pending: str | None = None
    for line_no, text, is_added in f.new_side():
        def add(eco: Ecosystem, name: str, spec: str, line_no: int = line_no, is_added: bool = is_added) -> None:
            v = _lower_bound(spec)
            if v and is_added:
                out.append(Dependency(eco, name.lower() if eco == "pypi" else name, v, f.path, line_no, spec))

        if kind == "npm-manifest":
            m = _NPM_DEP.match(text)
            if m and m.group(1) not in _NPM_NON_DEPS and re.search(r"\d", m.group(2)):
                add("npm", m.group(1), m.group(2))
        elif kind == "npm-lock":
            if (m := _LOCK_KEY.match(text)):
                pending = m.group(1)
            elif pending and (m := _LOCK_VER.match(text)):
                add("npm", pending, m.group(1)); pending = None
        elif kind == "pnpm-lock":
            if (m := _PNPM.match(text)):
                add("npm", m.group(1), m.group(2))
        elif kind == "yarn-lock":
            if (m := _YARN_KEY.match(text)):
                pending = m.group(1)
            elif pending and (m := _YARN_VER.match(text)):
                add("npm", pending, m.group(1)); pending = None
        elif kind == "requirements":
            if (m := _REQ.match(text)):
                add("pypi", m.group(1), m.group(3))
        elif kind == "pyproject":
            for m in _PYPROJECT_STR.finditer(text):
                add("pypi", m.group(1), m.group(3))
            if (m := _TOML_KV.match(text)) and m.group(1).lower() not in ("python", "name", "version", "requires-python", "description", "readme", "license"):
                spec = m.group(2) or m.group(3) or ""
                if re.search(r"\d", spec) and not _PYPROJECT_STR.search(text):
                    add("pypi", m.group(1), spec)
        elif kind in ("py-lock", "cargo-lock"):
            if (m := _TOML_NAME.match(text)):
                pending = m.group(1)
            elif pending and (m := _TOML_VERSION.match(text)):
                add("pypi" if kind == "py-lock" else "cargo", pending, m.group(1)); pending = None
        elif kind == "cargo-manifest":
            if (m := _TOML_KV.match(text)) and m.group(1) not in ("name", "version", "edition", "rust-version", "license", "description", "authors"):
                spec = m.group(2) or m.group(3) or ""
                if re.search(r"\d", spec):
                    add("cargo", m.group(1), spec)
        elif kind == "go" and (m := _GO.match(text)):
            add("go", m.group(1), m.group(2))
    # dedupe (go.sum lists each module twice)
    seen: set[tuple[str, str, str]] = set()
    uniq: list[Dependency] = []
    for d in out:
        k = (d.ecosystem, d.name, d.version)
        if k not in seen:
            seen.add(k); uniq.append(d)
    return uniq


def rule_set_version(advisories: Iterable[Advisory]) -> str:
    adv = list(advisories)
    return f"advisories@{max((a.published for a in adv), default='none')}+{len(adv)}"


_SEV_BLOCKING = {"critical", "high"}


def run_sca(files: list[DiffFile], advisories: tuple[Advisory, ...] | None = None) -> SecurityCheck:
    try:
        adv = advisories if advisories is not None else default_advisories()
    except Exception as exc:  # noqa: BLE001 - no advisory list ⇒ the check did NOT run (never "passed")
        return SecurityCheck(method="sca", result="not_run", summary=f"advisory list unavailable: {exc}", examined=0, total=len(files))
    manifests = [f for f in files if _manifest_kind(f.path)]
    deps = [d for f in manifests for d in extract_dependencies(f)]
    by_pkg: dict[tuple[str, str], list[Advisory]] = {}
    for a in adv:
        by_pkg.setdefault((a.ecosystem, a.package.lower() if a.ecosystem == "pypi" else a.package), []).append(a)
    findings: list[Finding] = []
    for d in deps:
        for a in by_pkg.get((d.ecosystem, d.name), []):
            if not affected(a, d.version):
                continue
            fix = next((r.fixed for r in a.ranges if r.fixed), None)
            findings.append(Finding(
                source="security", rule_id=f"sca.{a.id}", severity=a.severity, category="security", file=d.file, line=d.line,
                title=f"{d.name}@{d.version} is affected by {a.id}",
                rationale=f"{a.summary} ({', '.join([a.id, *a.aliases])}). Declared `{d.declared}`."
                          + (f" Upgrade to {fix} or later." if fix else " No fixed version is listed; replace the dependency."),
            ))
    blocking = [f for f in findings if f.severity in _SEV_BLOCKING]
    lims = ["offline advisory snapshot (no network); only dependencies declared or locked in this change are checked"]
    return SecurityCheck(
        method="sca", result="failed" if blocking else "passed", examined=len(files), total=len(files), findings=tuple(findings),
        summary=f"{len(manifests)} manifest/lockfile(s), {len(deps)} dependency declaration(s) checked against {len(adv)} advisories; "
                f"{len(blocking)} critical/high, {len(findings) - len(blocking)} other",
        rule_set_version=rule_set_version(adv), limitations=tuple(lims) if manifests else (),
    )
