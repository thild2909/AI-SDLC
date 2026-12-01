"""HTTP surface for groundedness verification (mounted by msn_ai.http_api.create_app).

  POST /v1/verify/groundedness
    {text?, claims?: [{id?, text, citations?}], evidence: [{id, text}], requireCitations?, mode?: rule|model}
    → GroundednessReport.to_dict() (per-claim verdicts, groundedScore, grounded)

No proto RPC fits (AttributionService only has Attribute), so this is HTTP-only; in-process callers use
`GroundednessVerifier` directly. Auth/roles as the memory reads (member/lead/admin/approver/auditor); the tenant comes
from the credential (used only to attribute model usage). Text and evidence are untrusted data.
"""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel


class _Body(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class ClaimIn(_Body):
    id: str = Field(default="", max_length=128)
    text: str = Field(min_length=1, max_length=4000)
    citations: list[str] = Field(default_factory=list, max_length=50)


class EvidenceIn(_Body):
    id: str = Field(min_length=1, max_length=256)
    text: str = Field(max_length=50_000)


class GroundednessBody(_Body):
    text: str = Field(default="", max_length=100_000)
    claims: list[ClaimIn] | None = Field(default=None, max_length=200)
    evidence: list[EvidenceIn] = Field(max_length=200)
    require_citations: bool = False
    mode: Literal["rule", "model"] | None = None


def mount_groundedness(app: Any, deps: Any, auth: Any) -> None:
    from fastapi import Depends, HTTPException

    from msn_ai.http_api import _READ_ROLES, Principal

    from .groundedness import Claim, Evidence, GroundednessVerifier

    @app.post("/v1/verify/groundedness")
    def verify_groundedness(body: GroundednessBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        if not p.roles.intersection(_READ_ROLES):
            raise HTTPException(403, f"requires one of {', '.join(_READ_ROLES)}")
        if body.claims is None and not body.text.strip():
            raise HTTPException(400, "text or claims required")
        if len({e.id for e in body.evidence}) != len(body.evidence):
            raise HTTPException(400, "evidence ids must be unique")
        verifier: GroundednessVerifier | None = getattr(deps, "groundedness_verifier", None)
        if verifier is None or (body.mode and body.mode != verifier.mode):
            verifier = GroundednessVerifier.from_settings(llm=getattr(deps, "llm", None), mode=body.mode)
        claims = None if body.claims is None else [
            Claim(c.id or f"c{i + 1}", c.text, tuple(dict.fromkeys(c.citations))) for i, c in enumerate(body.claims)]
        rep = verifier.verify([Evidence(e.id, e.text) for e in body.evidence], body.text, claims,
                              require_citations=body.require_citations, tenant_id=p.tenant_id)
        return rep.to_dict()
