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
from dataclasses import dataclass, replace
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .types import DiffFile, Finding, SecurityCheck, Severity

if TYPE_CHECKING:  # the knowledge package is heavy to import; the models are only read here
    from msn_ai.knowledge.kb.policy_models import LicensePolicyContent, TechStackContent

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
    #: SPDX license expression when the lockfile records it (npm package-lock v2/v3 `packages[*].license`), else "unknown"
    license: str = "unknown"
    #: declared in a manifest (package.json, requirements, pyproject, go.mod, Cargo.toml) rather than only locked
    direct: bool = False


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
_LOCK_LICENSE = re.compile(r'^\s*"license"\s*:\s*"([^"]*)"')
_DIRECT_KINDS = {"npm-manifest", "requirements", "pyproject", "go", "cargo-manifest"}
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
    direct = kind in _DIRECT_KINDS and not f.path.lower().endswith("go.sum")
    lock_idx: int | None = None  # npm-lock: index in `out` of the package block being read (its license follows the version)
    for line_no, text, is_added in f.new_side():
        def add(eco: Ecosystem, name: str, spec: str, line_no: int = line_no, is_added: bool = is_added) -> bool:
            v = _lower_bound(spec)
            if v and is_added:
                out.append(Dependency(eco, name.lower() if eco == "pypi" else name, v, f.path, line_no, spec, direct=direct))
                return True
            return False

        if kind == "npm-manifest":
            m = _NPM_DEP.match(text)
            if m and m.group(1) not in _NPM_NON_DEPS and re.search(r"\d", m.group(2)):
                add("npm", m.group(1), m.group(2))
        elif kind == "npm-lock":
            if (m := _LOCK_KEY.match(text)):
                pending, lock_idx = m.group(1), None
            elif pending and (m := _LOCK_VER.match(text)):
                lock_idx = len(out) - 1 if add("npm", pending, m.group(1)) else None
                pending = None
            elif lock_idx is not None and (m := _LOCK_LICENSE.match(text)):
                out[lock_idx] = replace(out[lock_idx], license=m.group(1).strip() or "unknown"); lock_idx = None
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


def collect_dependencies(files: list[DiffFile]) -> list[Dependency]:
    """Every dependency the change declares or locks (manifest declarations first, then lockfile entries)."""
    deps = [d for f in files if _manifest_kind(f.path) for d in extract_dependencies(f)]
    return sorted(deps, key=lambda d: not d.direct)


# ---------------------------------------------------------------- organization policy (license + approved tech stack)
ORG_POLICY_VERSION = "msn-org-policy@1.0.0"
#: gate mapping: the platform counts critical/high findings as blocking (reviews.service recordCheckEvidence)
POLICY_SEVERITY: dict[str, Severity] = {"blocking": "high", "warning": "medium"}


def _spdx_base(lic: str) -> str:
    s = lic.strip().lower()
    for suffix in ("-or-later", "-only", "+"):
        s = s.removesuffix(suffix)
    return s


def license_alternatives(expr: str) -> list[list[str]]:
    """SPDX expression → OR-alternatives of AND-terms (normalised: lower case, `-only`/`-or-later`/`+` dropped; `WITH`
    exceptions ignored). Parentheses are flattened — enough for the expressions lockfiles carry."""
    s = re.sub(r"[()]", " ", expr or "")
    alts: list[list[str]] = []
    for alt in re.split(r"\s+or\s+|/", s, flags=re.IGNORECASE):
        terms = [_spdx_base(re.split(r"\s+with\s+", t, flags=re.IGNORECASE)[0]) for t in re.split(r"\s+and\s+", alt, flags=re.IGNORECASE)]
        terms = [t for t in terms if t]
        if terms:
            alts.append(terms)
    return alts


def _known_license(lic: str) -> bool:
    s = (lic or "").strip().lower()
    return bool(s) and s != "unknown" and not s.startswith("see license")


def _pkg_matches(dep: Dependency, name: str, ecosystem: str | None, packages: Iterable[str] = ()) -> bool:
    if ecosystem and ecosystem != dep.ecosystem:
        return False
    n = dep.name.lower()
    return n == name.strip().lower() or n in {p.strip().lower() for p in packages}


def check_org_policy(deps: Iterable[Dependency], license_policy: LicensePolicyContent | None, tech_stack: TechStackContent | None, *,
                     license_ref: str = "", stack_ref: str = "") -> list[Finding]:
    """Organization policy over the dependencies of a change (pure).

    license: a license in `forbidden` (every OR-alternative hits one) → blocking; `review_required` → warning; with a
             non-empty `allowed`, a known license outside it, or an unknown license, → warning. `forbidden_packages` → blocking.
    stack:   a dependency implementing a `forbidden` entry → blocking; a `hold` entry → warning (no new usage);
             `strict` and a DIRECT dependency matching no entry → warning.
    Packages match case-insensitively, by ecosystem when the policy entry names one.
    """
    out: list[Finding] = []
    seen: set[tuple[str, str]] = set()

    def emit(rule: str, sev: str, d: Dependency, title: str, why: str) -> None:
        if (rule, f"{d.ecosystem}:{d.name.lower()}") in seen:
            return
        seen.add((rule, f"{d.ecosystem}:{d.name.lower()}"))
        out.append(Finding(source="security", rule_id=rule, severity=POLICY_SEVERITY[sev], category="security", file=d.file, line=d.line,
                           title=title, rationale=why))

    lp = license_policy
    forbidden = {_spdx_base(x) for x in (lp.forbidden if lp else [])}
    review = {_spdx_base(x) for x in (lp.review_required if lp else [])}
    allowed = {_spdx_base(x) for x in (lp.allowed if lp else [])}
    lref = f" (policy {license_ref})" if license_ref else ""
    sref = f" (policy {stack_ref})" if stack_ref else ""
    for d in deps:
        if lp:
            fp = next((p for p in lp.forbidden_packages if _pkg_matches(d, p.name, p.ecosystem)), None)
            if fp:
                emit("org_policy.package.forbidden", "blocking", d, f"{d.name} is a forbidden package",
                     f"The organization forbids `{fp.name}`{lref}." + (f" Reason: {fp.reason}" if fp.reason else "") + " Remove the dependency.")
            if _known_license(d.license):
                alts = license_alternatives(d.license)
                if alts and all(any(t in forbidden for t in a) for a in alts):
                    emit("org_policy.license.forbidden", "blocking", d, f"{d.name}@{d.version} uses forbidden license {d.license}",
                         f"License `{d.license}` is forbidden by the organization license policy{lref}. Replace the dependency.")
                elif alts and all(any(t in forbidden or t in review for t in a) for a in alts):
                    emit("org_policy.license.review_required", "warning", d, f"{d.name}@{d.version}: license {d.license} needs legal review",
                         f"License `{d.license}` requires review under the organization license policy{lref}.")
                elif allowed and alts and not any(all(t in allowed for t in a) for a in alts):
                    emit("org_policy.license.not_allowed", "warning", d, f"{d.name}@{d.version}: license {d.license} is not on the allowed list",
                         f"The organization allows only {', '.join(sorted(allowed))}{lref}; `{d.license}` is not among them.")
            elif allowed:
                emit("org_policy.license.unknown", "warning", d, f"{d.name}@{d.version}: license unknown",
                     f"The lockfile does not record a license for `{d.name}` and the organization allows only listed licenses{lref}; confirm the license.")
        if tech_stack:
            entry = next((e for e in tech_stack.entries if _pkg_matches(d, e.name, e.ecosystem, e.packages)), None)
            if entry is None:
                if tech_stack.strict and d.direct:
                    emit("org_policy.stack.unlisted", "warning", d, f"{d.name} is not in the approved tech stack",
                         f"The organization tech stack is strict{sref}: `{d.name}` matches no approved entry. Propose it to the stack before use.")
            elif entry.status == "forbidden":
                emit("org_policy.stack.forbidden", "blocking", d, f"{d.name} implements forbidden technology {entry.name}",
                     f"`{entry.name}` ({entry.category}) is forbidden in the organization tech stack{sref}." + (f" Reason: {entry.reason}" if entry.reason else ""))
            elif entry.status == "hold":
                emit("org_policy.stack.hold", "warning", d, f"{d.name}: {entry.name} is on hold (no new usage)",
                     f"`{entry.name}` ({entry.category}) is on hold in the organization tech stack{sref}: no new usage." + (f" Reason: {entry.reason}" if entry.reason else ""))
    return out
