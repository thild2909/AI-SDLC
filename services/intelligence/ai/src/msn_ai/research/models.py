"""Typed research inputs: sources the agent fetched, claims it wants to rely on, the options being compared."""
from __future__ import annotations

from enum import StrEnum

from pydantic import BaseModel, ConfigDict, Field, model_validator


class SourceKind(StrEnum):
    # primary / authoritative
    OFFICIAL_DOCS = "official_docs"        # vendor / project documentation
    STANDARD = "standard"                  # RFC, W3C, ISO, OWASP …
    ADVISORY = "advisory"                  # CVE / GHSA / NVD / vendor security advisory
    RELEASE_NOTES = "release_notes"        # changelog, releases page
    SOURCE_CODE = "source_code"            # the repository itself (code, tests, README)
    # secondary
    PAPER = "paper"
    ISSUE_TRACKER = "issue_tracker"        # GitHub issues / discussions, Jira
    QA_SITE = "qa_site"                    # Stack Overflow …
    BLOG = "blog"
    # community / social
    FORUM = "forum"                        # Reddit, Hacker News, V2EX …
    SOCIAL = "social"                      # X/Twitter, Mastodon …
    VIDEO = "video"
    UNKNOWN = "unknown"


PRIMARY_KINDS = frozenset({SourceKind.OFFICIAL_DOCS, SourceKind.STANDARD, SourceKind.ADVISORY,
                           SourceKind.RELEASE_NOTES, SourceKind.SOURCE_CODE})
COMMUNITY_KINDS = frozenset({SourceKind.FORUM, SourceKind.SOCIAL, SourceKind.VIDEO, SourceKind.UNKNOWN})


class ClaimVerdict(StrEnum):
    VERIFIED = "verified"            # backed by a credible, fresh primary source
    CORROBORATED = "corroborated"    # ≥2 independent (different site) credible secondary sources
    UNVERIFIED = "unverified"        # single secondary source, or community-only
    CONTESTED = "contested"          # credible contradicting evidence at least as strong as the support
    UNSUPPORTED = "unsupported"      # cites no usable source


ADR_READY = frozenset({ClaimVerdict.VERIFIED, ClaimVerdict.CORROBORATED})


class Source(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=64)
    url: str = Field(min_length=4, max_length=2048)
    title: str = ""
    kind: SourceKind | None = None      # None ⇒ classified by code from the URL
    retrieved_at: str                    # ISO-8601 (provenance: when the tool gateway fetched it)
    published_at: str | None = None      # ISO-8601 date of the content, if known
    content_hash: str = ""               # sha256 of the fetched content (dedup + tamper evidence)
    fetched_via: str = ""                # tool gateway capability / evidence ref, e.g. "web.fetch" / "evidence://…"
    excerpt: str = Field(default="", max_length=4000)  # untrusted DATA


class Claim(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^CLM-\d+$")
    statement: str = Field(min_length=5)
    supports: list[str] = Field(default_factory=list)     # source ids
    contradicts: list[str] = Field(default_factory=list)  # source ids
    volatile: bool = False  # fast-moving fact (versions, pricing, limits, compatibility): shorter freshness half-life


class ResearchDossier(BaseModel):
    model_config = ConfigDict(extra="forbid")
    question: str = Field(min_length=5)
    options: list[str] = Field(default_factory=list)
    recommendation: str = ""
    decisive_claims: list[str] = Field(default_factory=list)  # claim ids the recommendation depends on
    sources: list[Source] = Field(min_length=1)
    claims: list[Claim] = Field(min_length=1)

    @model_validator(mode="after")
    def _refs(self) -> ResearchDossier:
        ids = [s.id for s in self.sources]
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate source ids")
        known = set(ids)
        cids = {c.id for c in self.claims}
        if len(cids) != len(self.claims):
            raise ValueError("duplicate claim ids")
        for c in self.claims:
            bad = [s for s in [*c.supports, *c.contradicts] if s not in known]
            if bad:
                raise ValueError(f"{c.id} cites unknown source(s) {bad}")
        bad_dec = [c for c in self.decisive_claims if c not in cids]
        if bad_dec:
            raise ValueError(f"decisive_claims reference unknown claim(s) {bad_dec}")
        return self
