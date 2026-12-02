"""HTTP surface of the deployment triage agent (mounted by msn_ai.http_api.create_app).

  POST /v1/ops/triage   TriageRequest (camelCase) [+ "mode": "rule" | "model"]  →  TriageReport (camelCase)

HTTP-only: `IntelligenceService` has no RPC for it (AnalyzeIncident covers monitoring incidents, not release
verification failures) and api/proto is not edited here. Requested contract: `rpc TriageDeployment(
TriageDeploymentRequest) returns (DeploymentTriageReport)` mirroring models.py.

Auth as the other read endpoints (member/lead/admin/approver/auditor, or the platform service token + x-msn-tenant).
Read-only: the endpoint stores nothing; the caller (platform deployments) persists the report.

Config (env, `OpsTriageSettings`): MSN_OPS_TRIAGE_MODE (model | rule, default model — falls back to rule when no LLM is
available, i.e. MSN_LLM_MODE=fake without an injected client), MSN_OPS_TRIAGE_MODEL_TIER (default balanced).
"""
from __future__ import annotations

from typing import Any, Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from .models import TriageRequest


class OpsTriageSettings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="MSN_OPS_TRIAGE_", extra="ignore")
    mode: Literal["rule", "model"] = "model"
    model_tier: Literal["fast", "balanced", "frontier"] = "balanced"


class TriageBody(TriageRequest):
    mode: Literal["rule", "model"] | None = Field(default=None)


def build_agent(deps: Any, mode: str | None = None) -> Any:
    from msn_ai.core.settings import get_settings

    from .triage import DeploymentTriageAgent

    cfg = OpsTriageSettings()
    m = mode or cfg.mode
    llm = getattr(deps, "llm", None)
    if m == "model" and llm is None and get_settings().llm_mode != "fake":
        from msn_ai.core.llm import default_llm

        llm = default_llm()
    verifier = getattr(deps, "groundedness_verifier", None)
    kw: dict[str, Any] = {"verifier": verifier} if verifier is not None else {}
    return DeploymentTriageAgent(llm=llm, mode="model" if (m == "model" and llm is not None) else "rule",
                                 model_tier=cfg.model_tier, **kw)


def mount_triage(app: Any, deps: Any, auth: Any) -> None:
    from fastapi import Depends, HTTPException

    from msn_ai.http_api import _READ_ROLES, Principal

    @app.post("/v1/ops/triage")
    def triage(body: TriageBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        if not p.roles.intersection(_READ_ROLES):
            raise HTTPException(403, f"requires one of {', '.join(_READ_ROLES)}")
        agent = getattr(deps, "triage_agent", None)
        if agent is None or (body.mode and body.mode != agent.mode):
            agent = build_agent(deps, body.mode)
        req = TriageRequest.model_validate(body.model_dump(exclude={"mode"}))
        return agent.triage(req, tenant_id=p.tenant_id).model_dump(mode="json", by_alias=True)  # type: ignore[no-any-return]
