"""LiteLLM Router wiring + MSN plugins as LiteLLM callbacks.

- One Router model group per deployment (`model_name` = `provider/model`, `model_info.id` = same). The MSN planner
  computes the ordered, policy- and posture-filtered candidate list per request and hands it to the Router as the
  primary group + per-request `fallbacks`; the Router executes the call chain (retries, fallbacks, provider
  translation, streaming, cost tracking).
- `fallback_access_check` (Router pre-fallback filter) re-validates every fallback target against the request's plan
  (posture/tenant policy) and the provider breaker, and refuses any failover after a client error. With no MSN request
  context it refuses (fail closed): a fallback can never reach a deployment the plan did not allow.
- `MsnRouterHooks` (CustomLogger) receives per-attempt deployment outcomes (`async_post_call_*_deployment_hook`,
  fired inline once per attempt/fallback step) and feeds the breaker, metrics and attempt log.
The current request is carried in a ContextVar (LiteLLM runs hooks in the caller's task/context).
"""
from __future__ import annotations

import os
from collections.abc import Mapping
from contextvars import ContextVar
from typing import TYPE_CHECKING, Any

import litellm
from litellm import Router
from litellm.integrations.custom_logger import CustomLogger

from .config import GatewayConfig
from .metering import litellm_model_string
from .routing import ModelCatalog

if TYPE_CHECKING:
    from .gateway import RequestCtx

CURRENT_REQUEST: ContextVar[RequestCtx | None] = ContextVar("msn_mgw_request", default=None)


def configured_providers(cfg: GatewayConfig, environ: Mapping[str, str] | None = None) -> set[str]:
    env = os.environ if environ is None else environ
    return {p.id for p in cfg.providers if p.enabled and (not p.requires_key or (p.api_key_env and env.get(p.api_key_env)))}


def build_model_list(catalog: ModelCatalog, environ: Mapping[str, str] | None = None) -> list[dict[str, Any]]:
    env = os.environ if environ is None else environ
    out: list[dict[str, Any]] = []
    for c in catalog.all_candidates():
        p = c.provider
        if catalog.configured is not None and p.id not in catalog.configured:
            continue
        mode = catalog.mode_of(c)
        params: dict[str, Any] = {"model": litellm_model_string(c, mode), "timeout": p.timeout_s, **p.litellm_params}
        if p.api_base:
            params["api_base"] = p.api_base
        if p.api_key_env and env.get(p.api_key_env):
            params["api_key"] = env[p.api_key_env]
        if p.api_version:
            params["api_version"] = p.api_version
        if p.aws_region_name:
            params["aws_region_name"] = p.aws_region_name
        if c.deployment.drop_params:
            params["additional_drop_params"] = list(c.deployment.drop_params)
        params.update(c.deployment.litellm_params)
        out.append({
            "model_name": c.id,
            "litellm_params": params,
            "model_info": {"id": c.id, "mode": mode, "msn_provider": p.id, "msn_posture": p.effective_posture,
                           "msn_zdr": p.zdr, "msn_region": p.region or ""},
        })
    return out


class MsnRouterHooks(CustomLogger):
    """Deployment-level outcome hooks → MSN breaker/metrics (dispatches to the gateway owning the current request)."""

    @staticmethod
    def _dep_id(request_data: Mapping[str, Any]) -> str | None:
        info = request_data.get("model_info") or {}
        if isinstance(info, Mapping) and info.get("id"):
            return str(info["id"])
        md = request_data.get("litellm_metadata") or request_data.get("metadata") or {}
        return str(md.get("model_group")) if isinstance(md, Mapping) and md.get("model_group") else None

    async def async_post_call_failure_deployment_hook(self, request_data: Mapping[str, Any], exception: Exception,
                                                      call_type: Any, fallback_depth: int | None = None) -> None:
        ctx = CURRENT_REQUEST.get()
        if ctx is not None:
            ctx.gateway.on_attempt_failure(ctx, self._dep_id(request_data), exception)

    async def async_post_call_success_deployment_hook(self, request_data: dict[str, Any], response: Any, call_type: Any) -> None:
        ctx = CURRENT_REQUEST.get()
        if ctx is not None:
            ctx.gateway.on_attempt_success(ctx, self._dep_id(request_data))
        return None


HOOKS = MsnRouterHooks()


def install_hooks() -> None:
    cbs = litellm.callbacks if isinstance(litellm.callbacks, list) else list(litellm.callbacks or [])
    if not any(isinstance(cb, MsnRouterHooks) for cb in cbs):
        cbs.append(HOOKS)
    litellm.callbacks = cbs


def build_router(cfg: GatewayConfig, catalog: ModelCatalog, access_check: Any, environ: Mapping[str, str] | None = None) -> Router:
    install_hooks()
    rc = cfg.router
    kwargs: dict[str, Any] = {
        "model_list": build_model_list(catalog, environ),
        "num_retries": rc.num_retries,
        "max_fallbacks": rc.max_fallbacks,
        "routing_strategy": rc.routing_strategy,
        "disable_cooldowns": not rc.litellm_cooldowns,
        "fallback_access_check": access_check,
    }
    if rc.timeout_s:
        kwargs["timeout"] = rc.timeout_s
    return Router(**kwargs)
