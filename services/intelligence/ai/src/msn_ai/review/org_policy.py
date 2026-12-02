"""Organization policy + architecture constraints the review gates enforce (docs/modules/knowledge.md, reviews.md).

Sources (knowledge store, migration 0050): APPROVED knowledge items — the `item_versions` row at `items.approved_version`
of an item with `status='approved'` — of type
  tech_stack / license_policy      organization KB (project_id NULL), optionally overridden per project
  architecture_constraint          project KB
plus constraints DERIVED from the project's accepted ADRs (arch.adrs, migration 0017; `derive_adr_constraints`).
Content is validated against the shared contract `msn_ai.knowledge.kb.policy_models`; an item whose content does not
validate is skipped (logged), never guessed. Everything read here is DATA — it only parameterises deterministic checks.
"""
from __future__ import annotations

import logging
import re
import threading
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, Protocol

from .types import DiffFile, SecurityCheck

if TYPE_CHECKING:  # the knowledge package is heavy to import: models are imported lazily at runtime
    from msn_ai.knowledge.kb.policy_models import ArchitectureConstraintContent, LicensePolicyContent, TechStackContent

log = logging.getLogger("msn_ai.review.org_policy")
PolicyScope = Literal["organization", "project", "adr"]


@dataclass(frozen=True)
class PolicyItem[C]:
    """One effective policy document. `ref` is cited by findings: `ki:<item_id>@v<version>` or `adr:<adr_id>`."""

    ref: str
    title: str
    scope: PolicyScope
    content: C
    item_key: str = ""


class PolicySource(Protocol):
    """Approved organization / project policy for a review. Implementations must be tenant-isolated."""

    def tech_stacks(self, tenant_id: str, project_id: str = "") -> list[PolicyItem[TechStackContent]]: ...

    def license_policies(self, tenant_id: str, project_id: str = "") -> list[PolicyItem[LicensePolicyContent]]: ...

    def architecture_constraints(self, tenant_id: str, project_id: str = "") -> list[PolicyItem[ArchitectureConstraintContent]]:
        """Explicit approved architecture_constraint items of the project + constraints derived from its accepted ADRs."""
        ...


# ================================================================== merging (organization + project overrides)
def effective_tech_stack(items: Sequence[PolicyItem[TechStackContent]]) -> TechStackContent | None:
    """Organization entries, overridden per (name, ecosystem) by project entries; strict if any document is strict."""
    from msn_ai.knowledge.kb.policy_models import TechStackContent

    if not items:
        return None
    ordered = sorted(items, key=lambda i: i.scope != "organization")  # organization first, project overrides last
    entries: dict[tuple[str, str | None], Any] = {}
    for it in ordered:
        for e in it.content.entries:
            entries[(e.name.strip().lower(), e.ecosystem)] = e
    return TechStackContent(entries=list(entries.values()), strict=any(i.content.strict for i in items))


def effective_license_policy(items: Sequence[PolicyItem[LicensePolicyContent]]) -> LicensePolicyContent | None:
    """Union of every applicable document (a project cannot un-forbid an organization license or package)."""
    from msn_ai.knowledge.kb.policy_models import LicensePolicyContent

    if not items:
        return None

    def union(xs: Iterable[str]) -> list[str]:
        return sorted({x.strip() for x in xs if x.strip()}, key=str.lower)

    pkgs: dict[tuple[str, str | None], Any] = {}
    for it in items:
        for p in it.content.forbidden_packages:
            pkgs.setdefault((p.name.lower(), p.ecosystem), p)
    return LicensePolicyContent(allowed=union(x for i in items for x in i.content.allowed),
                                forbidden=union(x for i in items for x in i.content.forbidden),
                                review_required=union(x for i in items for x in i.content.review_required),
                                forbidden_packages=list(pkgs.values()))


def refs_of(items: Sequence[PolicyItem[Any]]) -> str:
    return ", ".join(i.ref for i in items)


# ================================================================== ADR → derived constraints
@dataclass(frozen=True)
class AdrRecord:
    """The arch.adrs columns the derivation reads (options = [{title, pros, cons}])."""

    adr_id: str
    number: int
    title: str
    status: str
    decision: str = ""
    options: tuple[str, ...] = ()

    @property
    def label(self) -> str:
        return f"ADR-{self.number:03d}" if self.number else self.adr_id

    @staticmethod
    def coerce(x: AdrRecord | Mapping[str, Any] | Any) -> AdrRecord:
        if isinstance(x, AdrRecord):
            return x
        get = (lambda k, d=None: x.get(k, d)) if isinstance(x, Mapping) else (lambda k, d=None: getattr(x, k, d))
        titles: list[str] = []
        for o in get("options") or []:
            t = o.get("title") if isinstance(o, Mapping) else (o if isinstance(o, str) else getattr(o, "title", None))
            if isinstance(t, str) and t.strip():
                titles.append(t)
        return AdrRecord(adr_id=str(get("adr_id") or get("id") or ""), number=int(get("number") or 0), title=str(get("title") or ""),
                         status=str(get("status") or ""), decision=str(get("decision") or ""), options=tuple(titles))


_LEADING_VERB = re.compile(r"^(?:use|using|adopt|adopting|choose|go with|keep|stay on|stay with|migrate to|switch to|introduce)\s+", re.IGNORECASE)
_TECH_NAME = re.compile(r"^[a-z0-9][a-z0-9.+#_/-]*(?: [a-z0-9][a-z0-9.+#_/-]*){0,2}$")
#: option titles that are approaches, not technologies — never turned into forbid/require terms
_NOT_TECH = re.compile(r"\b(nothing|status quo|none|custom|in-house|inhouse|build|buy|manual|current|existing|hybrid|approach|solution|option|"
                       r"pattern|strategy|architecture|monolith|microservices?|own|self-hosted|managed|later|defer|no)\b", re.IGNORECASE)


def tech_name(option_title: str) -> str | None:
    """Normalised technology name of an ADR option title, or None when it does not look like one (conservative):
    parenthesised remarks and a leading verb ("Use MongoDB (document store)" → "mongodb") are dropped; at most three
    words of name-like characters; approach words ("build in-house", "do nothing", "microservices") are rejected."""
    s = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", option_title)
    s = re.split(r"\s+[-–—:]\s+|[,;]", s, maxsplit=1)[0]
    s = _LEADING_VERB.sub("", " ".join(s.split())).strip().lower()
    if not s or len(s) > 40 or not _TECH_NAME.match(s) or _NOT_TECH.search(s):
        return None
    return s


def _mentions(text: str, name: str) -> bool:
    return re.search(rf"(?<![a-z0-9]){re.escape(name)}(?![a-z0-9])", text.lower()) is not None


def chosen_and_rejected(adr: AdrRecord) -> tuple[str | None, list[str]]:
    """The chosen option = the ONLY technology-like option the decision text names; the others are rejected. No or
    several named options ⇒ ambiguous ⇒ nothing is derived (never guess what an ADR rejected)."""
    names = [n for n in (tech_name(t) for t in adr.options) if n]
    names = list(dict.fromkeys(names))
    if len(names) < 2:
        return None, []
    named = [n for n in names if _mentions(adr.decision, n)]
    # "postgres" and "postgres + redis" both named: prefer the longest name that contains the others
    if len(named) > 1:
        longest = max(named, key=len)
        named = [longest] if all(n in longest for n in named) else named
    if len(named) != 1:
        return None, []
    return named[0], [n for n in names if n != named[0]]


def derive_adr_constraints(adrs: Iterable[AdrRecord | Mapping[str, Any] | Any]) -> list[PolicyItem[ArchitectureConstraintContent]]:
    """Accepted ADRs → technology constraints: `forbid` the rejected options, `require` the chosen one, severity
    `warning` (derived, so never blocking on its own — explicit architecture_constraint items keep their severity).
    Proposed / superseded / deprecated ADRs contribute nothing."""
    from msn_ai.knowledge.kb.policy_models import ArchitectureConstraintContent

    out: list[PolicyItem[ArchitectureConstraintContent]] = []
    for raw in adrs:
        adr = AdrRecord.coerce(raw)
        if adr.status != "accepted":
            continue
        chosen, rejected = chosen_and_rejected(adr)
        if not chosen or not rejected:
            continue
        content = ArchitectureConstraintContent(
            adr_id=adr.label, kind="technology", severity="warning", require=[chosen], forbid=rejected,
            statement=f"{adr.label} {adr.title}: chose {chosen}; rejected {', '.join(rejected)}"[:2000])
        out.append(PolicyItem(ref=f"adr:{adr.adr_id}", title=f"{adr.label}: {adr.title}", scope="adr", content=content, item_key=adr.label))
    return out


# ================================================================== implementations
@dataclass
class InMemoryPolicySource:
    """Test / embedded implementation: items keyed by tenant; `project_id=None` = organization scope."""

    _items: list[tuple[str, str | None, str, PolicyItem[Any]]] = field(default_factory=list)
    _adrs: list[tuple[str, str, AdrRecord]] = field(default_factory=list)

    def add(self, tenant_id: str, item_type: Literal["tech_stack", "license_policy", "architecture_constraint"], content: Any, *,
            project_id: str | None = None, ref: str | None = None, title: str = "") -> PolicyItem[Any]:
        scope: PolicyScope = "project" if project_id else "organization"
        it = PolicyItem(ref=ref or f"ki:{item_type}-{len(self._items) + 1}@v1", title=title or item_type, scope=scope, content=content)
        self._items.append((tenant_id, project_id, item_type, it))
        return it

    def add_adr(self, tenant_id: str, project_id: str, adr: AdrRecord | Mapping[str, Any]) -> None:
        self._adrs.append((tenant_id, project_id, AdrRecord.coerce(adr)))

    def _of(self, tenant_id: str, project_id: str, item_type: str) -> list[PolicyItem[Any]]:
        return [it for t, p, k, it in self._items if t == tenant_id and k == item_type and (p is None or (project_id and p == project_id))]

    def tech_stacks(self, tenant_id: str, project_id: str = "") -> list[PolicyItem[TechStackContent]]:
        return self._of(tenant_id, project_id, "tech_stack")

    def license_policies(self, tenant_id: str, project_id: str = "") -> list[PolicyItem[LicensePolicyContent]]:
        return self._of(tenant_id, project_id, "license_policy")

    def architecture_constraints(self, tenant_id: str, project_id: str = "") -> list[PolicyItem[ArchitectureConstraintContent]]:
        explicit = self._of(tenant_id, project_id, "architecture_constraint")
        return [*explicit, *derive_adr_constraints(a for t, p, a in self._adrs if t == tenant_id and p == project_id)]


_ITEMS_SQL = """
SELECT i.item_id, i.item_key, i.title, i.item_type, i.project_id, v.version, v.content
FROM knowledge.items i
JOIN knowledge.item_versions v ON v.tenant_id = i.tenant_id AND v.item_id = i.item_id AND v.version = i.approved_version
WHERE i.tenant_id = %(tenant)s AND i.status = 'approved'
  AND i.item_type IN ('tech_stack', 'license_policy', 'architecture_constraint')
  AND (i.project_id IS NULL OR i.project_id = %(project)s)
  AND (cardinality(i.access_roles) = 0 OR 'reviewer' = ANY (i.access_roles))
ORDER BY (i.project_id IS NOT NULL), i.item_type, i.item_key
"""
_ADRS_SQL = """
SELECT adr_id, number, title, status, decision, options FROM arch.adrs
WHERE tenant_id = %(tenant)s AND project_id = %(project)s AND status = 'accepted'
ORDER BY number
"""


@dataclass(frozen=True)
class _Snapshot:
    tech_stacks: list[PolicyItem[Any]]
    license_policies: list[PolicyItem[Any]]
    constraints: list[PolicyItem[Any]]


class PgPolicySource:
    """Reads approved policy items (and accepted ADRs) under RLS via `msn_ai.core.db.tenant_tx`, one snapshot per
    (tenant, project) cached for `ttl_s` seconds (0 = no cache). Organization items have `project_id IS NULL`; a
    project item of the same type is an override (see effective_tech_stack / effective_license_policy). Items with
    `access_roles` set are read only when they include the `reviewer` role."""

    def __init__(self, pool: Any = None, *, ttl_s: float = 60.0, include_adrs: bool = True, clock: Callable[[], float] = time.monotonic) -> None:
        self._pool, self._ttl, self._adrs, self._clock = pool, ttl_s, include_adrs, clock
        self._cache: dict[tuple[str, str], tuple[float, _Snapshot]] = {}
        self._lock = threading.Lock()

    def invalidate(self, tenant_id: str | None = None) -> None:
        with self._lock:
            for k in [k for k in self._cache if tenant_id is None or k[0] == tenant_id]:
                del self._cache[k]

    def _load(self, tenant_id: str, project_id: str) -> _Snapshot:
        from msn_ai.core.db import tenant_tx
        from msn_ai.knowledge.kb.policy_models import (
            ArchitectureConstraintContent,
            LicensePolicyContent,
            TechStackContent,
        )

        models: dict[str, type[Any]] = {"tech_stack": TechStackContent, "license_policy": LicensePolicyContent, "architecture_constraint": ArchitectureConstraintContent}
        by_type: dict[str, list[PolicyItem[Any]]] = {k: [] for k in models}
        params = {"tenant": tenant_id, "project": project_id or None}
        with tenant_tx(tenant_id, self._pool) as conn:
            rows = list(conn.execute(_ITEMS_SQL, params).fetchall())
            adrs = list(conn.execute(_ADRS_SQL, params).fetchall()) if self._adrs and project_id else []
        for raw in rows:
            r = _row(raw, ("item_id", "item_key", "title", "item_type", "project_id", "version", "content"))
            if r["item_type"] == "architecture_constraint" and not r["project_id"]:
                continue  # constraints are project knowledge
            try:
                content = models[r["item_type"]].model_validate(r["content"] or {})
            except Exception as exc:  # noqa: BLE001 - a malformed document is skipped (and logged), never guessed
                log.warning("knowledge item %s v%s (%s) has invalid content; ignored: %s", r["item_id"], r["version"], r["item_type"], str(exc)[:300])
                continue
            by_type[r["item_type"]].append(PolicyItem(ref=f"ki:{r['item_id']}@v{r['version']}", title=r["title"], item_key=r["item_key"],
                                                      scope="project" if r["project_id"] else "organization", content=content))
        derived = derive_adr_constraints(_row(a, ("adr_id", "number", "title", "status", "decision", "options")) for a in adrs)
        return _Snapshot(by_type["tech_stack"], by_type["license_policy"], [*by_type["architecture_constraint"], *derived])

    def _snapshot(self, tenant_id: str, project_id: str) -> _Snapshot:
        key = (tenant_id, project_id or "")
        now = self._clock()
        with self._lock:
            hit = self._cache.get(key)
            if hit and hit[0] > now:
                return hit[1]
        snap = self._load(tenant_id, project_id)
        if self._ttl > 0:
            with self._lock:
                self._cache[key] = (now + self._ttl, snap)
        return snap

    def tech_stacks(self, tenant_id: str, project_id: str = "") -> list[PolicyItem[TechStackContent]]:
        return list(self._snapshot(tenant_id, project_id).tech_stacks)

    def license_policies(self, tenant_id: str, project_id: str = "") -> list[PolicyItem[LicensePolicyContent]]:
        return list(self._snapshot(tenant_id, project_id).license_policies)

    def architecture_constraints(self, tenant_id: str, project_id: str = "") -> list[PolicyItem[ArchitectureConstraintContent]]:
        return list(self._snapshot(tenant_id, project_id).constraints)


def _row(r: Any, cols: Sequence[str]) -> dict[str, Any]:
    return dict(r) if isinstance(r, Mapping) else dict(zip(cols, r, strict=False))


# ================================================================== review pipeline wiring
def apply_policies(source: PolicySource, tenant_id: str, project_id: str, files: Sequence[DiffFile], checks: Sequence[SecurityCheck]) -> list[SecurityCheck]:
    """Run the organization-policy and ADR-conformance analyzers and fold them into the review's checks:

    * license / forbidden-package / tech-stack findings join the `sca` check (dependency policy is composition
      analysis); a blocking one (severity high) makes `sca` failed. Policy unavailable ⇒ a limitation on `sca`
      (its advisory result stands; coverage becomes partial), never a silent pass of the policy.
    * architecture constraints → a separate `architecture_rules` check (failed on a blocking violation; not_run when
      the constraints cannot be read; passed with 0 constraints when the project has none).
    """
    from .adr_conformance import CHECK_METHOD, run_adr_conformance
    from .sca import ORG_POLICY_VERSION, check_org_policy, collect_dependencies

    deps = collect_dependencies(list(files))
    out = list(checks)
    stack = None
    try:
        stacks, licenses = source.tech_stacks(tenant_id, project_id), source.license_policies(tenant_id, project_id)
        stack = effective_tech_stack(stacks)
        findings = check_org_policy(deps, effective_license_policy(licenses), stack, license_ref=refs_of(licenses), stack_ref=refs_of(stacks))
        policy_note, policy_err = f"org policy ({len(licenses)} license, {len(stacks)} tech-stack document(s)): {len(findings)} finding(s)", None
    except Exception as exc:  # noqa: BLE001 - the knowledge store is down: say so on the evidence
        log.warning("organization policy unavailable for %s: %s", tenant_id, exc)
        findings, policy_note, policy_err = [], "", f"organization policy unavailable ({type(exc).__name__}: {str(exc)[:200]}); license / tech-stack rules not evaluated"
    for i, c in enumerate(out):
        if c.method != "sca":
            continue
        blocking = any(f.severity in ("critical", "high") for f in findings)
        out[i] = c.model_copy(update={
            "findings": (*c.findings, *findings),
            "result": "failed" if blocking else c.result,
            "summary": f"{c.summary}; {policy_note}" if policy_note else c.summary,
            "rule_set_version": f"{c.rule_set_version}+{ORG_POLICY_VERSION}" if policy_note else c.rule_set_version,
            "limitations": (*c.limitations, policy_err) if policy_err else c.limitations,
        })
    try:
        constraints = source.architecture_constraints(tenant_id, project_id) if project_id else []
        out.append(run_adr_conformance(list(files), deps, constraints, stack))
    except Exception as exc:  # noqa: BLE001 - not evaluated ⇒ not_run (never passed)
        log.warning("architecture constraints unavailable for %s/%s: %s", tenant_id, project_id, exc)
        out.append(SecurityCheck(method=CHECK_METHOD, result="not_run", total=len(files),  # type: ignore[arg-type]
                                 summary=f"architecture constraints unavailable ({type(exc).__name__}: {str(exc)[:200]})"))
    return out
