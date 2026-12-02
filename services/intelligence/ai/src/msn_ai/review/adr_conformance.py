"""ADR conformance gate: does the change respect the project's architecture constraints?

Every applicable `ArchitectureConstraintContent` (explicit approved architecture_constraint items + constraints derived
from accepted ADRs, msn_ai.review.org_policy) is checked against what the change ADDS (pure, offline, deterministic):

  forbid    package names / technology names / import prefixes, matched against
              - dependencies the change declares or locks (sca.collect_dependencies)
              - import statements on added lines (JS/TS import/require/export-from/import(), Python import/from, Go imports)
              - config: container images (compose / k8s `image:`, Dockerfile `FROM`), connection-string schemes
                (`mongodb://` …) on any added line, and the bare technology name in config files (.env, .ini, compose …)
            A technology name expands to its packages / images / URL schemes via the approved tech stack entry of the
            same name (`TechStackEntry.packages`) and a small built-in table of well-known technologies.
  require   kind=dependency: a dependency of the same tech-stack category as a required one, added while the required
            one is not → warning (a competing choice).
  applies_to_paths  globs (`**` aware); empty = the whole repository.

Findings cite the ADR / constraint ref and the offending file:line; severity from the constraint (blocking → high,
warning → medium, the platform's blocking threshold is critical/high). The diff is DATA: nothing in it is executed.
"""
from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from functools import lru_cache
from typing import TYPE_CHECKING, Any

from .analyzers import is_doc, lang_of
from .sca import POLICY_SEVERITY, Dependency
from .types import DiffFile, Finding, SecurityCheck

if TYPE_CHECKING:
    from msn_ai.knowledge.kb.policy_models import ArchitectureConstraintContent, TechStackContent

    from .org_policy import PolicyItem

ADR_RULES_VERSION = "msn-adr-conformance@1.0.0"
_LIMITATION = ("forbidden technologies are matched by package / import / image / URL-scheme name on added lines only "
               "(no data-flow or transitive-usage analysis)")
CHECK_METHOD = "architecture_rules"  # the platform's evidence method for architecture rule checks (evidence/gates.ts L2_METHODS)


@dataclass(frozen=True)
class Tech:
    packages: tuple[str, ...] = ()
    images: tuple[str, ...] = ()
    schemes: tuple[str, ...] = ()


def _t(packages: str = "", images: str = "", schemes: str = "") -> Tech:
    sp = lambda s: tuple(x for x in s.split() if x)
    return Tech(sp(packages), sp(images), sp(schemes))


_MONGO = _t("mongodb mongoose pymongo motor mongoengine go.mongodb.org/mongo-driver", "mongo mongodb mongodb/mongodb-community-server", "mongodb mongodb+srv")
_PG = _t("pg postgres pg-promise psycopg psycopg2 psycopg2-binary asyncpg github.com/jackc/pgx github.com/lib/pq", "postgres postgresql", "postgres postgresql")
#: well-known technologies → the packages / images / URL schemes that implement them (lower case)
BUILTIN_TECH: dict[str, Tech] = {
    "mongodb": _MONGO, "mongo": _MONGO,
    "postgresql": _PG, "postgres": _PG,
    "mysql": _t("mysql mysql2 pymysql mysqlclient mysql-connector-python github.com/go-sql-driver/mysql", "mysql", "mysql"),
    "mariadb": _t("mariadb", "mariadb", "mariadb"),
    "sqlite": _t("sqlite3 better-sqlite3 github.com/mattn/go-sqlite3", "", "sqlite"),
    "redis": _t("redis ioredis github.com/redis/go-redis github.com/go-redis/redis", "redis", "redis rediss"),
    "cassandra": _t("cassandra-driver github.com/gocql/gocql", "cassandra", ""),
    "couchdb": _t("nano couchdb", "couchdb", ""),
    "dynamodb": _t("@aws-sdk/client-dynamodb", "amazon/dynamodb-local", ""),
    "elasticsearch": _t("elasticsearch @elastic/elasticsearch", "elasticsearch docker.elastic.co/elasticsearch/elasticsearch", ""),
    "neo4j": _t("neo4j neo4j-driver", "neo4j", "neo4j bolt"),
    "kafka": _t("kafkajs kafka-python confluent-kafka github.com/segmentio/kafka-go", "apache/kafka confluentinc/cp-kafka bitnami/kafka", ""),
    "rabbitmq": _t("amqplib pika github.com/rabbitmq/amqp091-go", "rabbitmq", "amqp amqps"),
}


# ================================================================== globs
@lru_cache(maxsize=512)
def _glob_re(glob: str) -> re.Pattern[str]:
    g = glob.strip().removeprefix("./").removeprefix("/") or "**"
    out, i = "", 0
    while i < len(g):
        if g.startswith("**/", i):
            out, i = out + "(?:.*/)?", i + 3
        elif g.startswith("**", i):
            out, i = out + ".*", i + 2
        elif g[i] == "*":
            out, i = out + "[^/]*", i + 1
        elif g[i] == "?":
            out, i = out + "[^/]", i + 1
        else:
            out, i = out + re.escape(g[i]), i + 1
    if g.endswith("/"):
        out += ".*"
    return re.compile(f"^{out}$", re.IGNORECASE)


def path_applies(path: str, globs: Sequence[str]) -> bool:
    """True when `path` matches one of the globs (empty = whole repository). A glob without a slash also matches by
    file name anywhere (`*.ts`), like .gitignore."""
    if not globs:
        return True
    p = path.removeprefix("./")
    for g in globs:
        if _glob_re(g).match(p) or ("/" not in g.strip("/") and _glob_re(g).match(p.rsplit("/", 1)[-1])):
            return True
    return False


# ================================================================== what the change adds
@dataclass(frozen=True)
class ImportRef:
    file: str
    line: int
    module: str
    lang: str


_JS_IMPORT = re.compile(r"""(?:^\s*import\s[^'"]*?from\s*|^\s*import\s*|^\s*export\s[^'"]*?from\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)['"]([^'"\s]+)['"]""")
_PY_IMPORT = re.compile(r"^\s*import\s+([A-Za-z_][\w.]*(?:\s+as\s+\w+)?(?:\s*,\s*[A-Za-z_][\w.]*(?:\s+as\s+\w+)?)*)")
_PY_FROM = re.compile(r"^\s*from\s+([A-Za-z_][\w.]*)\s+import\b")
_GO_IMPORT = re.compile(r"""^\s*(?:import\s+)?(?:[A-Za-z_.][\w]*\s+)?"([^"\s]+)"\s*(?://.*)?$""")


def extract_imports(files: Iterable[DiffFile]) -> list[ImportRef]:
    """Modules imported on ADDED lines of source files."""
    out: list[ImportRef] = []
    for f in files:
        lang = lang_of(f.path)
        if f.binary or f.status == "deleted" or lang not in ("js", "py", "go"):
            continue
        for ln, text in f.added():
            if lang == "js":
                out += [ImportRef(f.path, ln, m.group(1), lang) for m in _JS_IMPORT.finditer(text)]
            elif lang == "py":
                if (m := _PY_FROM.match(text)):
                    out.append(ImportRef(f.path, ln, m.group(1), lang))
                elif (m := _PY_IMPORT.match(text)):
                    out += [ImportRef(f.path, ln, part.split()[0], lang) for part in m.group(1).split(",") if part.strip()]
            elif (m := _GO_IMPORT.match(text)):
                out.append(ImportRef(f.path, ln, m.group(1), lang))
    return out


def _import_candidates(imp: ImportRef) -> set[str]:
    m = imp.module.lower()
    if imp.lang == "js":
        m = m.removeprefix("node:")
        parts = m.split("/")
        root = "/".join(parts[:2]) if m.startswith("@") else parts[0]
        return {m, root}
    if imp.lang == "py":
        return {m, m.split(".")[0]}
    return {m}


_IMAGE = re.compile(r"""^\s*-?\s*image\s*:\s*['"]?([^\s'"#]+)""", re.IGNORECASE)
_FROM = re.compile(r"^\s*FROM\s+(?:--platform=\S+\s+)?([^\s]+)", re.IGNORECASE)
_MANIFESTS = ("package.json", "package-lock.json", "npm-shrinkwrap.json", "pyproject.toml", "cargo.toml", "tsconfig.json")
_CONFIG_FILE = re.compile(r"(^|/)(\.env[^/]*|[^/]+\.(env|ini|cfg|conf|properties|toml|ya?ml|json)|Dockerfile[^/]*|[^/]+\.Dockerfile)$", re.IGNORECASE)


def _image_names(ref: str) -> set[str]:
    r = ref.lower().split("@", 1)[0]
    last = r.rsplit("/", 1)[-1]
    if ":" in last:
        r = r[: len(r) - len(last)] + last.split(":", 1)[0]
    for prefix in ("docker.io/library/", "docker.io/", "library/", "index.docker.io/library/"):
        if r.startswith(prefix):
            r = r[len(prefix):]
            break
    return {r, r.rsplit("/", 1)[-1]}


# ================================================================== matching
@dataclass(frozen=True)
class _Terms:
    term: str
    packages: frozenset[str]
    images: frozenset[str]
    schemes: frozenset[str]


def expand_term(term: str, tech_stack: TechStackContent | None) -> _Terms:
    t = term.strip().lower()
    b = BUILTIN_TECH.get(t, Tech())
    pk = {t, *b.packages}
    if tech_stack:
        for e in tech_stack.entries:
            if e.name.strip().lower() == t or t in {p.lower() for p in e.packages}:
                pk |= {p.lower() for p in e.packages} | {e.name.strip().lower()}
    return _Terms(t, frozenset(pk), frozenset({t, *b.images}), frozenset(b.schemes))


def _name_matches(name: str, packages: Iterable[str], *, py: bool = False) -> str | None:
    n = name.lower()
    for p in packages:
        if not p:
            continue
        if n == p or n.startswith(p if p.endswith("/") else p + "/") or (py and n.startswith(p + ".")):
            return p
    return None


def _severity(c: ArchitectureConstraintContent) -> str:
    return POLICY_SEVERITY[c.severity]


def check_adr_conformance(files: Sequence[DiffFile], deps: Sequence[Dependency], constraints: Sequence[PolicyItem[ArchitectureConstraintContent]],
                          tech_stack: TechStackContent | None = None, imports: Sequence[ImportRef] | None = None) -> list[Finding]:
    imps = list(imports) if imports is not None else extract_imports(files)
    out: list[Finding] = []
    seen: set[tuple[str, ...]] = set()

    def emit(key: tuple[str, ...], item: PolicyItem[Any], sev: str, file: str, line: int, title: str, why: str, rule: str) -> None:
        if key in seen:
            return
        seen.add(key)
        c = item.content
        cite = f"{c.adr_id} / {item.ref}" if c.adr_id and c.adr_id not in item.ref else item.ref
        out.append(Finding(source="analyzer", rule_id=f"adr_conformance.{rule}", severity=sev, category="correctness", file=file, line=line,  # type: ignore[arg-type]
                           title=f"[{cite}] {title}"[:300], rationale=f"{why} Constraint ({cite}): {c.statement}"[:4000]))

    added_files = [f for f in files if not f.binary and f.status != "deleted"]
    for item in constraints:
        c = item.content
        globs = c.applies_to_paths
        sev = _severity(c)
        for term in c.forbid:
            tm = expand_term(term, tech_stack)
            if not tm.term:
                continue
            # dependencies (manifest declarations first; one finding per package)
            for d in deps:
                if not path_applies(d.file, globs):
                    continue
                if (p := _name_matches(d.name, tm.packages)):
                    emit((item.ref, tm.term, "dep", d.name.lower()), item, sev, d.file, d.line, f"adds `{d.name}` ({term} is forbidden)",
                         f"`{d.name}` ({d.ecosystem}) implements `{term}`" + (f" (package `{p}`)" if p != tm.term else "") + ", which the architecture forbids.",
                         "forbidden_dependency")
            # import statements on added lines
            for imp in imps:
                if not path_applies(imp.file, globs):
                    continue
                for cand in _import_candidates(imp):
                    if _name_matches(cand, tm.packages, py=imp.lang == "py"):
                        emit((item.ref, tm.term, "imp", imp.file, str(imp.line)), item, sev, imp.file, imp.line, f"imports `{imp.module}` ({term} is forbidden)",
                             f"The change imports `{imp.module}`, an implementation of `{term}`, which the architecture forbids.", "forbidden_import")
                        break
            # config: images, URL schemes, bare technology name in config files
            scheme_re = re.compile(r"(?<![A-Za-z0-9+.-])(" + "|".join(re.escape(s) for s in sorted(tm.schemes, key=len, reverse=True)) + r")://", re.IGNORECASE) if tm.schemes else None
            word_re = re.compile(rf"(?<![A-Za-z0-9_-]){re.escape(tm.term)}(?![A-Za-z0-9_])", re.IGNORECASE)
            for f in added_files:
                if not path_applies(f.path, globs) or is_doc(f.path):
                    continue
                low = f.path.lower()
                dockerfile = "dockerfile" in low.rsplit("/", 1)[-1]
                is_config = bool(_CONFIG_FILE.search(f.path)) and not low.endswith(_MANIFESTS)
                for ln, text in f.added():
                    img = (_FROM.match(text) if dockerfile else None) or (_IMAGE.match(text) if is_config else None)
                    if img and _image_names(img.group(1)) & tm.images:
                        emit((item.ref, tm.term, "cfg", f.path, str(ln)), item, sev, f.path, ln, f"uses container image `{img.group(1)}` ({term} is forbidden)",
                             f"The change runs `{img.group(1)}`, an implementation of `{term}`, which the architecture forbids.", "forbidden_technology")
                    elif scheme_re and (m := scheme_re.search(text)):
                        emit((item.ref, tm.term, "cfg", f.path, str(ln)), item, sev, f.path, ln, f"connects to `{m.group(1).lower()}://` ({term} is forbidden)",
                             f"A `{m.group(1).lower()}://` connection string targets `{term}`, which the architecture forbids.", "forbidden_technology")
                    elif is_config and word_re.search(text):
                        emit((item.ref, tm.term, "cfg", f.path, str(ln)), item, sev, f.path, ln, f"configures `{term}` (forbidden)",
                             f"The configuration names `{term}`, which the architecture forbids.", "forbidden_technology")
        if c.kind == "dependency" and c.require and tech_stack:
            _competing(item, deps, tech_stack, emit, globs)
    return out


def _competing(item: PolicyItem[Any], deps: Sequence[Dependency], tech_stack: TechStackContent, emit: Any, globs: Sequence[str]) -> None:
    """kind=dependency `require`: a dependency of a required entry's category that is NOT the required one, added
    while the required one is not added → warning (always a warning: a competing choice, not a proven violation)."""
    c = item.content

    def entry_of(name: str, eco: str | None = None) -> Any:
        n = name.strip().lower()
        for e in tech_stack.entries:
            if (eco is None or e.ecosystem in (None, eco)) and (e.name.strip().lower() == n or n in {p.lower() for p in e.packages}):
                return e
        return None

    required = [e for e in (entry_of(r) for r in c.require) if e is not None]
    if not required:
        return
    req_pk = {p.lower() for e in required for p in e.packages} | {e.name.strip().lower() for e in required} | {r.strip().lower() for r in c.require}
    scoped = [d for d in deps if path_applies(d.file, globs)]
    if any(d.name.lower() in req_pk for d in scoped):
        return
    cats = {e.category for e in required}
    for d in scoped:
        e = entry_of(d.name, d.ecosystem)
        if e is not None and e.category in cats and e not in required:
            req = ", ".join(x.name for x in required)
            emit((item.ref, "require", d.name.lower()), item, POLICY_SEVERITY["warning"], d.file, d.line,
                 f"adds `{d.name}` ({e.name}) while the architecture requires {req}",
                 f"`{d.name}` implements `{e.name}`, a competing {e.category} to the required {req}.", "competing_dependency")


def run_adr_conformance(files: Sequence[DiffFile], deps: Sequence[Dependency], constraints: Sequence[PolicyItem[ArchitectureConstraintContent]],
                        tech_stack: TechStackContent | None = None) -> SecurityCheck:
    """The `architecture_rules` check: failed when a blocking constraint is violated (any high finding)."""
    findings = check_adr_conformance(files, deps, constraints, tech_stack)
    blocking = [f for f in findings if f.severity in ("critical", "high")]
    adrs = sorted({i.content.adr_id for i in constraints if i.content.adr_id})
    return SecurityCheck(
        method=CHECK_METHOD, result="failed" if blocking else "passed", examined=len(files), total=len(files), findings=tuple(findings),  # type: ignore[arg-type]
        rule_set_version=f"{ADR_RULES_VERSION}+{len(constraints)}c",
        summary=f"{len(constraints)} architecture constraint(s) ({len(adrs)} ADR(s)) over {len(files)} file(s), {len(deps)} dependency declaration(s); "
                f"{len(blocking)} blocking, {len(findings) - len(blocking)} warning(s)",
        limitations=(_LIMITATION,) if constraints else ())
