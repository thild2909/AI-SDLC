"""Model Router policy + tenant data policy (docs/04 §6).

Requested model → ordered candidate deployments:
  tier (`msn-balanced`) → its logical models/refs in order → each logical model's deployments in order;
  logical id (`claude-sonnet`) → its deployments; `provider/model` ref → that deployment first, then the other
  deployments of the same logical model (failover); external alias (`claude-sonnet-5-5`) → alias target.
Tenant policy then filters (provider/region allowlist, ZDR-required → ZDR only, model allowlist, context window,
session-token model scope), and failover is restricted to deployments whose posture ≥ the primary's.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from fnmatch import fnmatchcase
from typing import Any

from .config import Deployment, GatewayConfig, ModelMode, ProviderConfig, TenantPolicy


@dataclass(frozen=True)
class Candidate:
    deployment: Deployment
    provider: ProviderConfig
    logical: str | None

    @property
    def id(self) -> str:  # LiteLLM model group name
        return self.deployment.ref

    @property
    def posture(self) -> int:
        return self.provider.effective_posture


class RoutingError(Exception):
    def __init__(self, status: int, code: str, message: str, reasons: list[str] | None = None) -> None:
        super().__init__(message)
        self.status, self.code, self.message, self.reasons = status, code, message, reasons or []


@dataclass
class RoutePlan:
    requested: str
    candidates: list[Candidate]
    primary_posture: int
    rejected: list[tuple[str, str]] = field(default_factory=list)
    estimated_input_tokens: int = 0


class ModelCatalog:
    def __init__(self, cfg: GatewayConfig, configured: set[str] | None = None) -> None:
        self.cfg = cfg
        #: Provider ids with credentials available; None = all.
        self.configured = configured
        self._by_ref: dict[str, Candidate] = {}
        for logical, entry in cfg.models.items():
            for d in entry.deployments:
                self._by_ref.setdefault(d.ref, Candidate(d, cfg.provider(d.provider), logical))

    def candidate(self, ref: str) -> Candidate | None:
        return self._by_ref.get(ref)

    def all_candidates(self) -> list[Candidate]:
        return list(self._by_ref.values())

    def mode_of(self, c: Candidate) -> ModelMode:
        return self.cfg.models[c.logical].mode if c.logical else "chat"

    def resolve_name(self, requested: str) -> str:
        if requested in self.cfg.tiers or requested in self.cfg.models or requested in self._by_ref:
            return requested
        if requested.startswith("tier:") and requested[5:] in self.cfg.tiers:
            return requested[5:]
        if requested in self.cfg.model_aliases:
            return self.cfg.model_aliases[requested]
        for pattern, target in self.cfg.model_aliases.items():
            if fnmatchcase(requested, pattern):
                return target
        return requested

    def _expand(self, ref: str) -> list[Candidate]:
        if ref in self.cfg.models:
            return [self._by_ref[d.ref] for d in self.cfg.models[ref].deployments]
        c = self._by_ref.get(ref)
        if c is None:
            return []
        others = [self._by_ref[d.ref] for d in self.cfg.models[c.logical].deployments if d.ref != ref] if c.logical else []
        return [c, *others]

    def resolve(self, requested: str) -> list[Candidate]:
        if not isinstance(requested, str) or not requested:
            raise RoutingError(400, "invalid_request_error", "model is required")
        name = self.resolve_name(requested)
        raw = [c for r in self.cfg.tiers[name] for c in self._expand(r)] if name in self.cfg.tiers else self._expand(name)
        seen: set[str] = set()
        out = [c for c in raw if not (c.id in seen or seen.add(c.id))]  # type: ignore[func-returns-value]
        if not out:
            raise RoutingError(404, "not_found_error", f"unknown model {requested}")
        return out

    def names_matching(self, c: Candidate) -> set[str]:
        """Every name under which `c` may be allowlisted: ref, logical id, tiers containing it."""
        names = {c.id}
        if c.logical:
            names.add(c.logical)
        for tier, refs in self.cfg.tiers.items():
            if c.id in refs or (c.logical and c.logical in refs):
                names.add(tier)
        return names


def policy_violation(policy: TenantPolicy, c: Candidate, names: set[str]) -> str | None:
    p = c.provider
    if policy.allowed_providers is not None and p.id not in policy.allowed_providers:
        return f"provider {p.id} not in tenant allowlist"
    if policy.allowed_regions is not None:
        if not p.region:
            return f"provider {p.id} has no declared region (tenant restricts regions)"
        if p.region not in policy.allowed_regions:
            return f"region {p.region} not allowed for tenant"
    if policy.zdr_required and not p.zdr:
        return f"tenant requires zero-data-retention; {p.id} is not ZDR"
    if policy.allowed_models is not None and not names.intersection(policy.allowed_models):
        return f"model {c.logical or c.id} not in tenant allowlist"
    return None


def estimate_input_tokens(body: dict[str, Any]) -> int:
    relevant = {k: body.get(k) for k in ("system", "messages", "tools", "input")}
    return math.ceil(len(json.dumps(relevant, default=str)) / 4)


def plan_route(catalog: ModelCatalog, policy: TenantPolicy, requested: str, *, mode: ModelMode, estimated_input_tokens: int,
               session_models: tuple[str, ...] | None = None, excluded: frozenset[str] = frozenset()) -> RoutePlan:
    if estimated_input_tokens > policy.max_context_tokens:
        raise RoutingError(400, "invalid_request_error",
                           f"request (~{estimated_input_tokens} tokens) exceeds tenant max context {policy.max_context_tokens}")
    rejected: list[tuple[str, str]] = []
    allowed: list[Candidate] = []
    for c in catalog.resolve(requested):
        names = catalog.names_matching(c)
        reason = None
        if catalog.mode_of(c) != mode:
            reason = f"{c.id} is a {catalog.mode_of(c)} model"
        elif not c.provider.enabled or (catalog.configured is not None and c.provider.id not in catalog.configured):
            reason = f"provider {c.provider.id} not configured (no credentials)"
        else:
            reason = policy_violation(policy, c, names)
        if reason is None and c.id in excluded:
            reason = f"{c.id} disabled by the tenant routing override"
        if reason is None and session_models is not None and not names.intersection(session_models):
            reason = "model not allowed by session token"
        window = catalog.cfg.models[c.logical].context_window if c.logical else None
        if reason is None and window and estimated_input_tokens > window:
            reason = f"request (~{estimated_input_tokens} tokens) exceeds {c.id} context window {window}"
        if reason:
            rejected.append((c.id, reason))
        else:
            allowed.append(c)
    if not allowed:
        raise RoutingError(403, "permission_error", f"no model allowed by tenant policy for {requested}",
                           [f"{r}: {why}" for r, why in rejected])
    primary_posture = allowed[0].posture
    candidates = []
    for i, c in enumerate(allowed):
        if i == 0 or c.posture >= primary_posture:
            candidates.append(c)
        else:
            rejected.append((c.id, f"posture {c.posture} below primary posture {primary_posture} (no failover downgrade)"))
    return RoutePlan(requested, candidates, primary_posture, rejected, estimated_input_tokens)
