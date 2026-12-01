"""Engineering research assessment (Agent-Reach pattern, re-implemented; docs/03 §12, ADR evidence).

Fetching is the Tool Gateway's job (web.fetch / github.* / MCP, egress allow-list, content-sufficiency checks). This
package decides, IN CODE, how much each fetched source and each claim can be trusted before it backs an ADR:
source kind, credibility, freshness, provenance, de-duplication, independent corroboration and contradiction.
Community content (forums, social, blogs) is never treated as verified fact on its own.
"""
from __future__ import annotations

from .assess import (
    ClaimAssessment,
    DossierAssessment,
    SourceAssessment,
    adr_evidence_markdown,
    assess_dossier,
    canonical_url,
    classify_source,
    frame_excerpts,
)
from .models import Claim, ClaimVerdict, ResearchDossier, Source, SourceKind

__all__ = [
    "Claim", "ClaimAssessment", "ClaimVerdict", "DossierAssessment", "ResearchDossier", "Source", "SourceAssessment",
    "SourceKind", "adr_evidence_markdown", "assess_dossier", "canonical_url", "classify_source", "frame_excerpts",
]
