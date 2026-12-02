"""Typed content of the Organization / architecture policy knowledge items that gates enforce
(knowledge.item_versions.content for item types tech_stack, license_policy, architecture_constraint).

Shared contract between the knowledge store (msn_ai.knowledge.kb) and the review gates (msn_ai.review.org_policy,
msn_ai.review.adr_conformance).
"""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

Ecosystem = Literal["npm", "pypi", "go", "cargo", "maven", "nuget", "other"]


class _M(BaseModel):
    model_config = ConfigDict(extra="forbid")


class TechStackEntry(_M):
    name: str = Field(min_length=1, max_length=120)
    category: Literal["language", "framework", "library", "database", "infrastructure", "tool", "service"]
    #: tech-radar ring: approved = use freely; trial = allowed with review; hold = no new usage; forbidden = blocked
    status: Literal["approved", "trial", "hold", "forbidden"]
    ecosystem: Ecosystem | None = None
    #: package names that implement this entry (e.g. MongoDB → ["mongodb", "mongoose", "pymongo"])
    packages: list[str] = Field(default_factory=list)
    versions: str | None = Field(default=None, max_length=120, description="allowed version range, free text")
    reason: str | None = Field(default=None, max_length=1000)


class TechStackContent(_M):
    entries: list[TechStackEntry] = Field(default_factory=list)
    #: when true, a dependency matching NO entry is reported (warning) — "only the approved stack"
    strict: bool = False


class ForbiddenPackage(_M):
    name: str = Field(min_length=1, max_length=200)
    ecosystem: Ecosystem | None = None
    reason: str = Field(default="", max_length=1000)


class LicensePolicyContent(_M):
    """SPDX identifiers (case-insensitive). A license in `forbidden` blocks; `review_required` warns; with a non-empty
    `allowed`, any other known license warns."""

    allowed: list[str] = Field(default_factory=list)
    forbidden: list[str] = Field(default_factory=list)
    review_required: list[str] = Field(default_factory=list)
    forbidden_packages: list[ForbiddenPackage] = Field(default_factory=list)


class ArchitectureConstraintContent(_M):
    """A machine-checkable consequence of an accepted ADR (or a project constraint)."""

    adr_id: str | None = None
    statement: str = Field(min_length=1, max_length=2000)
    kind: Literal["technology", "dependency", "layering", "api_version", "other"] = "technology"
    #: technology / package names that must be used (informational for `technology`, checked for `dependency`)
    require: list[str] = Field(default_factory=list)
    #: technology / package names / import prefixes that must NOT appear
    forbid: list[str] = Field(default_factory=list)
    #: glob patterns the constraint applies to (empty = whole repository)
    applies_to_paths: list[str] = Field(default_factory=list)
    severity: Literal["blocking", "warning"] = "blocking"
