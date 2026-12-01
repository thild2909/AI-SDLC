"""Per-tenant routing overrides (docs/modules/context-models.md "Model registry & routing").

The base Model Router policy is typed code (`defaults.py` / `GatewayConfig`); a tenant may override, as a typed and
validated change persisted in Postgres (`llm.routing_overrides`, one active version per tenant):

- `tiers`: the ordered model list (primary + fallbacks) of existing tiers (`msn-fast|msn-balanced|msn-frontier|…`);
- `disabled_deployments`: deployments never routed for the tenant;
- `tenant`: allow-lists (providers, regions, models), ZDR requirement, max context;
- `rate_limit`: requests / tokens per minute.

An override can only NARROW data handling: it may not lift `zdr_required` set by the base policy, nor widen a base
allow-list. Validation (`validate_override`) rejects unknown names, cross-mode tiers, duplicates and any tier that would
have no routable deployment left; the gateway refuses to persist an invalid override.
"""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .config import GatewayConfig, TenantPolicy
from .routing import ModelCatalog, RoutingError, plan_route

_TIER_RE = re.compile(r"^msn-[a-z0-9-]+$")


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class RateLimit(_Strict):
    requests_per_minute: int | None = Field(default=None, gt=0, le=100_000)
    tokens_per_minute: int | None = Field(default=None, gt=0, le=100_000_000)


class TenantRouting(_Strict):
    allowed_providers: tuple[str, ...] | None = None
    allowed_regions: tuple[str, ...] | None = None
    allowed_models: tuple[str, ...] | None = None
    zdr_required: bool | None = None
    max_context_tokens: int | None = Field(default=None, gt=0)


class RoutingOverride(_Strict):
    tiers: dict[str, tuple[str, ...]] = Field(default_factory=dict)
    disabled_deployments: tuple[str, ...] = ()
    tenant: TenantRouting | None = None
    rate_limit: RateLimit | None = None
    note: str = Field(default="", max_length=500)


@dataclass(frozen=True)
class ActiveOverride:
    tenant_id: str
    version: int
    override: RoutingOverride
    applied_by: str
    created_at: str
    change_id: str | None = None
    approval_id: str | None = None


def override_hash(o: RoutingOverride) -> str:
    return hashlib.sha256(json.dumps(o.model_dump(mode="json"), sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def parse_override(doc: Any) -> tuple[RoutingOverride | None, list[str]]:
    if not isinstance(doc, dict):
        return None, ["override must be a JSON object"]
    try:
        return RoutingOverride.model_validate(doc), []
    except ValidationError as e:
        return None, [f"{'.'.join(str(x) for x in err['loc']) or '<root>'}: {err['msg']}" for err in e.errors()]


def effective_policy(base: TenantPolicy, o: RoutingOverride | None) -> TenantPolicy:
    """Tenant policy with the override's allow-lists applied (intersected with the base: never widened)."""
    if o is None or o.tenant is None:
        return base
    t = o.tenant
    upd: dict[str, Any] = {}

    def narrow(base_v: tuple[str, ...] | None, new: tuple[str, ...] | None) -> tuple[str, ...] | None:
        if new is None:
            return base_v
        return tuple(x for x in new if base_v is None or x in base_v)

    upd["allowed_providers"] = narrow(base.allowed_providers, t.allowed_providers)
    upd["allowed_regions"] = narrow(base.allowed_regions, t.allowed_regions)
    upd["allowed_models"] = narrow(base.allowed_models, t.allowed_models)
    if t.zdr_required is not None:
        upd["zdr_required"] = base.zdr_required or t.zdr_required
    if t.max_context_tokens is not None:
        upd["max_context_tokens"] = min(base.max_context_tokens, t.max_context_tokens)
    return base.model_copy(update=upd)


def effective_config(cfg: GatewayConfig, o: RoutingOverride | None) -> GatewayConfig:
    """Config whose tiers carry the tenant's ordering (other tiers unchanged)."""
    if o is None or not o.tiers:
        return cfg
    return cfg.model_copy(update={"tiers": {**cfg.tiers, **o.tiers}})


def validate_override(cfg: GatewayConfig, base: TenantPolicy, o: RoutingOverride,
                      configured: set[str] | None = None) -> tuple[list[str], list[str]]:
    """(errors, warnings). Structural checks + an effective-plan check per tier (credentials are only a warning)."""
    errors: list[str] = []
    warnings: list[str] = []
    refs = {d.ref for m in cfg.models.values() for d in m.deployments}
    providers = {p.id for p in cfg.providers}
    names = set(cfg.tiers) | set(cfg.models) | refs
    catalog = ModelCatalog(cfg)

    def mode_of_ref(r: str) -> str | None:
        if r in cfg.models:
            return cfg.models[r].mode
        c = catalog.candidate(r)
        return catalog.mode_of(c) if c else None

    for tier, items in o.tiers.items():
        if not _TIER_RE.match(tier):
            errors.append(f"tier '{tier}' must match msn-<name>")
            continue
        if tier not in cfg.tiers:
            errors.append(f"unknown tier '{tier}' (overrides may reorder existing tiers only)")
            continue
        if not items:
            errors.append(f"tier '{tier}' needs at least one model")
        if len(set(items)) != len(items):
            errors.append(f"tier '{tier}' lists a model more than once")
        base_modes = {mode_of_ref(r) for r in cfg.tiers[tier]}
        for r in items:
            if r not in cfg.models and r not in refs:
                errors.append(f"tier '{tier}' references unknown model '{r}'")
            elif mode_of_ref(r) not in base_modes:
                errors.append(f"tier '{tier}' mixes modes: '{r}' is a {mode_of_ref(r)} model")
    for r in o.disabled_deployments:
        if r not in refs:
            errors.append(f"disabled deployment '{r}' does not exist")
    if o.tenant is not None:
        for p in o.tenant.allowed_providers or ():
            if p not in providers:
                errors.append(f"allowed provider '{p}' does not exist")
        for m in o.tenant.allowed_models or ():
            if m not in names:
                errors.append(f"allowed model '{m}' is not a tier, logical model or deployment")
        if base.zdr_required and o.tenant.zdr_required is False:
            errors.append("zdr_required is set by the base tenant policy and cannot be lifted by an override")
        for field in ("allowed_providers", "allowed_regions", "allowed_models"):
            new, old = getattr(o.tenant, field), getattr(base, field)
            if new is not None and old is not None and (extra := sorted(set(new) - set(old))):
                errors.append(f"{field} cannot widen the base policy (not allowed: {', '.join(extra)})")
    if errors:
        return errors, warnings
    # effective plan check: every tier must keep ≥1 routable deployment for this tenant
    eff_cfg = effective_config(cfg, o)
    pol = effective_policy(base, o)
    eff = ModelCatalog(eff_cfg, None)
    disabled = frozenset(o.disabled_deployments)
    for tier in sorted(set(cfg.tiers)):
        mode = "embedding" if all(eff.mode_of(c) == "embedding" for c in eff.resolve(tier)) else "chat"
        try:
            plan = plan_route(eff, pol, tier, mode=mode, estimated_input_tokens=0, excluded=disabled)  # type: ignore[arg-type]
        except RoutingError as e:
            (errors if tier in o.tiers else warnings).append(
                f"tier '{tier}' has no routable deployment for this tenant: {'; '.join(e.reasons) or e.message}")
            continue
        if configured is not None and not any(c.provider.id in configured for c in plan.candidates):
            warnings.append(f"tier '{tier}': no deployment in its plan has provider credentials configured")
    return errors, warnings


def describe_tiers(cfg: GatewayConfig, policy: TenantPolicy, o: RoutingOverride | None,
                   configured: set[str] | None) -> dict[str, dict[str, Any]]:
    """Effective plan per tier: ordered deployments (primary first, then fallbacks) and the rejected ones with reasons."""
    eff = ModelCatalog(effective_config(cfg, o), configured)
    pol = effective_policy(policy, o)
    disabled = frozenset(o.disabled_deployments) if o else frozenset()
    out: dict[str, dict[str, Any]] = {}
    for tier in cfg.tiers:
        mode = "embedding" if all(eff.mode_of(c) == "embedding" for c in eff.resolve(tier)) else "chat"
        try:
            plan = plan_route(eff, pol, tier, mode=mode, estimated_input_tokens=0, excluded=disabled)  # type: ignore[arg-type]
            out[tier] = {"mode": mode, "models": list(eff.cfg.tiers[tier]), "plan": [c.id for c in plan.candidates],
                         "rejected": [{"deployment": r, "reason": why} for r, why in plan.rejected],
                         "overridden": bool(o and tier in o.tiers)}
        except RoutingError as e:
            out[tier] = {"mode": mode, "models": list(eff.cfg.tiers[tier]), "plan": [], "error": e.message,
                         "rejected": [{"deployment": x.split(": ", 1)[0], "reason": x.split(": ", 1)[-1]} for x in e.reasons],
                         "overridden": bool(o and tier in o.tiers)}
    return out
