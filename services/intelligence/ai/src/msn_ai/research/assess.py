"""Code-owned source and claim assessment (credibility · freshness · provenance · dedup · corroboration · contradiction).

Every number here is computed by code from typed inputs; a model may FIND sources and DRAFT claims, it never grades them.
"""
from __future__ import annotations

import re
import secrets
from collections.abc import Iterable
from datetime import UTC, datetime
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from pydantic import BaseModel

from msn_ai.context.trust import frame, neutralize
from msn_ai.core.vocabulary import Trust

from .models import (
    ADR_READY,
    COMMUNITY_KINDS,
    PRIMARY_KINDS,
    Claim,
    ClaimVerdict,
    ResearchDossier,
    Source,
    SourceKind,
)

BASE_CREDIBILITY: dict[SourceKind, float] = {
    SourceKind.OFFICIAL_DOCS: 0.95, SourceKind.STANDARD: 0.95, SourceKind.ADVISORY: 0.95,
    SourceKind.RELEASE_NOTES: 0.9, SourceKind.SOURCE_CODE: 0.85, SourceKind.PAPER: 0.75,
    SourceKind.ISSUE_TRACKER: 0.6, SourceKind.QA_SITE: 0.5, SourceKind.BLOG: 0.45, SourceKind.FORUM: 0.3,
    SourceKind.VIDEO: 0.3, SourceKind.SOCIAL: 0.2, SourceKind.UNKNOWN: 0.25,
}
#: freshness half-life in days (standards and code age slowly; volatile facts — versions, limits, prices — fast)
HALF_LIFE_DAYS: dict[str, float] = {"stable": 1095.0, "default": 365.0, "volatile": 180.0}
UNDATED_FACTOR = 0.85
FRESHNESS_FLOOR = 0.3
PRIMARY_MIN = 0.6      # effective credibility a primary source needs to verify a claim
SECONDARY_MIN = 0.4    # effective credibility each corroborating secondary source needs
CONTRA_MIN = 0.4

_TRACKING = re.compile(r"^(utm_\w+|gclid|fbclid|ref|ref_src|source|mc_cid|mc_eid)$", re.IGNORECASE)
#: hosting platforms where the publisher is the first path segment, not the host
_MULTI_TENANT_HOSTS = frozenset({"github.com", "gitlab.com", "bitbucket.org", "medium.com", "dev.to", "hashnode.com",
                                 "gist.github.com"})


# ====================================================================== provenance helpers
def canonical_url(url: str) -> str:
    """https, no www., no fragment, no tracking params, sorted query, no trailing slash."""
    p = urlsplit(url.strip())
    host = (p.hostname or "").lower().removeprefix("www.")
    if p.port and p.port not in (80, 443):
        host = f"{host}:{p.port}"
    q = urlencode(sorted((k, v) for k, v in parse_qsl(p.query, keep_blank_values=True) if not _TRACKING.match(k)))
    path = re.sub(r"/+$", "", p.path) or ""
    return urlunsplit(("https", host, path, q, ""))


def publisher(url: str) -> str:
    """Independence key: registrable domain, or host/owner on multi-tenant hosting platforms."""
    p = urlsplit(canonical_url(url))
    host = p.hostname or ""
    labels = host.split(".")
    if len(labels) >= 3 and len(labels[-2]) <= 3 and len(labels[-1]) == 2:  # example.co.uk
        domain = ".".join(labels[-3:])
    else:
        domain = ".".join(labels[-2:])
    if host in _MULTI_TENANT_HOSTS or domain in _MULTI_TENANT_HOSTS:
        seg = next((s for s in p.path.split("/") if s), "")
        return f"{host}/{seg.lower()}" if seg else host
    if host.endswith(".github.io"):
        return host
    return domain


def classify_source(url: str) -> SourceKind:
    u = canonical_url(url)
    p = urlsplit(u)
    host, path = (p.hostname or ""), p.path.lower()
    if re.search(r"(^|\.)(rfc-editor\.org|ietf\.org|w3\.org|whatwg\.org|iso\.org|owasp\.org|ecma-international\.org)$",
                 host):
        return SourceKind.STANDARD
    if (re.search(r"(^|\.)(nvd\.nist\.gov|cve\.org|cve\.mitre\.org|osv\.dev)$", host)
            or "/security/advisories" in path or "/advisories/ghsa-" in path):
        return SourceKind.ADVISORY
    if host in ("github.com", "gitlab.com", "bitbucket.org"):
        if re.search(r"/(releases|tags)(/|$)|/changelog", path):
            return SourceKind.RELEASE_NOTES
        if re.search(r"/(issues|pull|pulls|discussions|merge_requests)(/|$)", path):
            return SourceKind.ISSUE_TRACKER
        return SourceKind.SOURCE_CODE
    if re.search(r"(changelog|release-notes|releases|whats-new)", path):
        return SourceKind.RELEASE_NOTES
    if re.search(r"(^|\.)(arxiv\.org|acm\.org|ieee\.org|usenix\.org|semanticscholar\.org)$", host):
        return SourceKind.PAPER
    if re.search(r"(^|\.)(stackoverflow\.com|stackexchange\.com|serverfault\.com|superuser\.com)$", host):
        return SourceKind.QA_SITE
    if re.search(r"(^|\.)(reddit\.com|news\.ycombinator\.com|v2ex\.com|lobste\.rs|discourse\.\w+)$", host):
        return SourceKind.FORUM
    if (re.fullmatch(r"(mobile\.)?(x\.com|twitter\.com)", host)  # exact: docs.x.com etc. are not social posts
            or re.search(r"(^|\.)(mastodon\.\w+|threads\.net|linkedin\.com|xiaohongshu\.com|weibo\.com)$", host)):
        return SourceKind.SOCIAL
    if re.search(r"(^|\.)(youtube\.com|youtu\.be|bilibili\.com|vimeo\.com)$", host):
        return SourceKind.VIDEO
    if re.search(r"(^|\.)(medium\.com|dev\.to|substack\.com|hashnode\.(com|dev)|blogspot\.com|wordpress\.com)$", host) \
            or re.search(r"(^|/)blog(s)?(/|$)", path) or host.startswith("blog."):
        return SourceKind.BLOG
    if (host.startswith(("docs.", "developer.", "developers.", "learn.", "api."))
            or host.endswith((".readthedocs.io", ".github.io"))
            or re.search(r"(^|/)(docs?|documentation|reference|manual|guide|api)(/|$)", path)):
        return SourceKind.OFFICIAL_DOCS
    return SourceKind.UNKNOWN


def _date(s: str | None) -> datetime | None:
    if not s:
        return None
    try:
        d = datetime.fromisoformat(s.strip())  # Python ≥ 3.11 parses a trailing "Z"
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=UTC)


def freshness(source: Source, kind: SourceKind, now: datetime, volatile: bool = False) -> tuple[float, list[str]]:
    pub = _date(source.published_at)
    if pub is None:
        return UNDATED_FACTOR, ["undated: freshness unknown"]
    age = max(0.0, (now - pub).total_seconds() / 86400.0)
    regime = "volatile" if volatile else "stable" if kind in (SourceKind.STANDARD, SourceKind.SOURCE_CODE) else "default"
    f = max(FRESHNESS_FLOOR, 0.5 ** (age / HALF_LIFE_DAYS[regime]))
    notes = [f"stale: {int(age)} days old ({regime} half-life {int(HALF_LIFE_DAYS[regime])} d)"] if f < 0.5 else []
    return round(f, 3), notes


# ====================================================================== assessments
class SourceAssessment(BaseModel):
    id: str
    canonical_url: str
    publisher: str
    kind: SourceKind
    primary: bool
    community: bool
    credibility: float          # base × freshness (non-volatile)
    duplicate_of: str | None = None
    limitations: list[str]


class ClaimAssessment(BaseModel):
    id: str
    statement: str
    verdict: ClaimVerdict
    support_strength: float
    contra_strength: float
    independent_publishers: list[str]
    supporting_sources: list[str]
    reasons: list[str]


class DossierAssessment(BaseModel):
    question: str
    sources: list[SourceAssessment]
    claims: list[ClaimAssessment]
    adr_ready: bool
    blockers: list[str]


def _assess_sources(sources: Iterable[Source], now: datetime) -> dict[str, SourceAssessment]:
    out: dict[str, SourceAssessment] = {}
    seen_url: dict[str, str] = {}
    seen_hash: dict[str, str] = {}
    for s in sources:
        kind = s.kind or classify_source(s.url)
        canon = canonical_url(s.url)
        f, notes = freshness(s, kind, now)
        lim = list(notes)
        if kind in COMMUNITY_KINDS:
            lim.append("community content: never verified on its own")
        if not s.content_hash:
            lim.append("no content hash: content cannot be re-checked")
        dup = seen_url.get(canon) or (seen_hash.get(s.content_hash) if s.content_hash else None)
        if dup:
            lim.append(f"duplicate of {dup}")
        else:
            seen_url[canon] = s.id
            if s.content_hash:
                seen_hash[s.content_hash] = s.id
        out[s.id] = SourceAssessment(id=s.id, canonical_url=canon, publisher=publisher(s.url), kind=kind,
                                     primary=kind in PRIMARY_KINDS, community=kind in COMMUNITY_KINDS,
                                     credibility=round(BASE_CREDIBILITY[kind] * f, 3), duplicate_of=dup,
                                     limitations=lim)
    return out


def _effective(sa: SourceAssessment, src: Source, claim: Claim, now: datetime) -> float:
    if not claim.volatile:
        return sa.credibility
    f, _ = freshness(src, sa.kind, now, volatile=True)
    return round(BASE_CREDIBILITY[sa.kind] * f, 3)


def _assess_claim(c: Claim, srcs: dict[str, Source], sas: dict[str, SourceAssessment], now: datetime) -> ClaimAssessment:
    def usable(ids: list[str]) -> list[tuple[SourceAssessment, float]]:
        out: list[tuple[SourceAssessment, float]] = []
        for i in dict.fromkeys(ids):
            sa = sas[i]
            root = sa.duplicate_of or sa.id
            if any((x.duplicate_of or x.id) == root for x, _ in out):
                continue  # duplicates of one document count once
            out.append((sa, _effective(sa, srcs[i], c, now)))
        return out

    sup, con = usable(c.supports), usable(c.contradicts)
    support = max((e for _, e in sup), default=0.0)
    contra = max((e for _, e in con), default=0.0)
    reasons: list[str] = []
    credible_secondary = {sa.publisher for sa, e in sup if not sa.primary and not sa.community and e >= SECONDARY_MIN}
    primary_ok = [sa for sa, e in sup if sa.primary and e >= PRIMARY_MIN]
    if not sup:
        verdict = ClaimVerdict.UNSUPPORTED
        reasons.append("cites no source")
    elif contra >= CONTRA_MIN and contra >= support:
        verdict = ClaimVerdict.CONTESTED
        reasons.append(f"contradicting evidence ({contra:.2f}) ≥ support ({support:.2f})")
    elif primary_ok:
        verdict = ClaimVerdict.VERIFIED
        reasons.append(f"primary source {primary_ok[0].id} ({primary_ok[0].kind.value})")
    elif len(credible_secondary) >= 2:
        verdict = ClaimVerdict.CORROBORATED
        reasons.append(f"{len(credible_secondary)} independent publishers")
    else:
        verdict = ClaimVerdict.UNVERIFIED
        if all(sa.community for sa, _ in sup):
            reasons.append("community-only sources")
        elif any(sa.primary for sa, _ in sup):
            reasons.append("primary source too stale or weak for this claim")
        else:
            reasons.append("needs a primary source or 2 independent credible publishers")
    return ClaimAssessment(id=c.id, statement=c.statement, verdict=verdict, support_strength=support,
                           contra_strength=contra, independent_publishers=sorted({sa.publisher for sa, _ in sup}),
                           supporting_sources=[sa.id for sa, _ in sup], reasons=reasons)


def assess_dossier(d: ResearchDossier, now: datetime | None = None) -> DossierAssessment:
    now = now or datetime.now(UTC)
    sas = _assess_sources(d.sources, now)
    srcs = {s.id: s for s in d.sources}
    claims = [_assess_claim(c, srcs, sas, now) for c in d.claims]
    by_id = {c.id: c for c in claims}
    decisive = d.decisive_claims or [c.id for c in d.claims]
    blockers = [f"{cid} is {by_id[cid].verdict.value}: {'; '.join(by_id[cid].reasons)}" for cid in decisive
                if by_id[cid].verdict not in ADR_READY]
    if d.recommendation and len(d.options) < 2:
        blockers.append("an ADR compares at least two alternatives")
    return DossierAssessment(question=d.question, sources=list(sas.values()), claims=claims,
                             adr_ready=not blockers, blockers=blockers)


# ====================================================================== outputs
def adr_evidence_markdown(d: ResearchDossier, a: DossierAssessment) -> str:
    """The `Evidence` section of an ADR: every claim with its verdict and citations (url, kind, dates, hash)."""
    srcs = {s.id: s for s in d.sources}
    sas = {s.id: s for s in a.sources}
    lines = [f"## Evidence — {d.question}", ""]
    for c in a.claims:
        lines.append(f"- **{c.id}** ({c.verdict.value}) {c.statement}")
        for sid in c.supporting_sources:
            s, sa = srcs[sid], sas[sid]
            lines.append(f"  - [{sid}] {sa.canonical_url} — {sa.kind.value}, credibility {sa.credibility:.2f}, "
                         f"published {s.published_at or 'unknown'}, retrieved {s.retrieved_at}"
                         + (f", sha256 {s.content_hash[:12]}" if s.content_hash else ""))
    if a.blockers:
        lines += ["", "### Not ready for decision", *[f"- {b}" for b in a.blockers]]
    return "\n".join(lines)


def frame_excerpts(d: ResearchDossier, nonce: str | None = None) -> str:
    """Fetched excerpts for a model context: each wrapped as untrusted DATA (nonce envelope, markers neutralised)."""
    n = nonce or secrets.token_hex(6)
    parts: list[str] = []
    for s in d.sources:
        if not s.excerpt:
            continue
        body, _ = neutralize(s.excerpt, n)
        parts.append(frame(slot="references", source_ref=canonical_url(s.url), version=s.retrieved_at,
                           trust=Trust.UNTRUSTED, framing="data", body=body, nonce=n))
    return "\n".join(parts)
