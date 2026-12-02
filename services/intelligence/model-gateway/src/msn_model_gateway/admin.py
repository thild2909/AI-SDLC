"""Admin API of the Model Gateway (service token only; the platform BFF is the caller). Tenant from `x-msn-tenant-id`.

  GET  /admin/deployments          providers, deployments (+ credentials, breaker health, prices, tiers) and, for a
                                   tenant, its effective tier plans + per-deployment stats from the usage ledger
  GET  /admin/routing              active override (version, document) + base and effective routing for the tenant
  POST /admin/routing/validate     dry-run: errors, warnings and the effective tier plans the override would produce
  PUT  /admin/routing              validate + persist a new active override version (optimistic `expected_version`)
  GET  /admin/usage/summary        per-deployment calls, errors, p50/p90 latency, cost from the usage ledger
  GET  /admin/providers                    provider views (write-only credentials: hasCredential, never the key)
  PUT  /admin/providers/{id}               set settings + credential {kind, api_base?, region?, enabled?, secret,
                                           actor, pending?} — `pending` holds it until /activate (prod approvals)
  POST /admin/providers/{id}/clear         remove the stored credential (env fallback) {actor, pending?}
  POST /admin/providers/{id}/activate      apply the pending change {version, actor, approval_id?}
  POST /admin/providers/{id}/discard       drop the pending change {actor}
  POST /admin/providers/{id}/approval      attach the Inbox approval id to the pending change {approval_id}
  POST /admin/providers/{id}/test          one test call through LiteLLM with the effective credential
  GET  /admin/prompt-log/settings          effective opt-in prompt log settings (source admin|config|default, ZDR block)
  PUT  /admin/prompt-log/settings          {enabled, sample_rate?, max_chars?, retention_days?, actor}; 409 for ZDR tenants
  GET  /admin/prompt-logs                  metadata (no content) filtered by task_id / run_id / trace_id / request_id /
                                           project_id / since_hours; paging `before=<next_before>`, `limit` ≤ 200
  GET  /admin/prompt-logs/{log_id}         decrypted redacted request + completion + the llm.usage row (audited)
  GET  /admin/models/comparison            per-model success/error rate, p50/p95, cost per call / per successful task,
                                           quality score + price (`since_hours`, `group_by=deployment|logical_model`)
  POST /admin/models/quality               ingest benchmark quality scores {suite, source?, run_id?, measured_at?,
                                           scores:[{model, score 0-1, samples?, pass_rate?, metrics?}]} (tenant optional)
  GET  /admin/models/scores                price + quality (+ observed reliability with a tenant) per chat deployment

Every change is a typed `RoutingOverride` (never YAML) and is refused when invalid (422) or stale (409).
"""
from __future__ import annotations

import datetime as dt
from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

import time

from .credentials import CredentialError, KINDS, now_iso, view
from .gateway import Gateway
from .overrides import describe_tiers, override_hash, parse_override, validate_override
from .config import PromptLogPolicy, TenantPolicy
from .modelstats import GLOBAL_TENANT, QualityIngest, QualityRecord, compare, quality_for
from .overrides import effective_policy
from .persistence import VersionConflict, summarize, usage_by_request
from .promptlog import PromptLogQuery, PromptLogRefused, char_cap, query_limit
from pydantic import ValidationError


def _err(status: int, code: str, message: str, **extra: Any) -> JSONResponse:
    return JSONResponse({"error": {"message": message, "type": code, "code": status, **extra}}, status_code=status)


def _since(gw: Gateway, hours: int) -> str:
    t = dt.datetime.fromtimestamp(gw.clock(), tz=dt.UTC) - dt.timedelta(hours=max(1, min(hours, 24 * 31)))
    return t.isoformat().replace("+00:00", "Z")


def build_admin_router(gw: Gateway, authenticate: Any) -> APIRouter:
    r = APIRouter(prefix="/admin")

    def service(request: Request, tenant_required: bool = True) -> tuple[str | None, JSONResponse | None]:
        p = authenticate(request)
        if isinstance(p, JSONResponse):
            return None, p
        if p.kind != "service":
            return None, _err(403, "permission_error", "admin endpoints require a service token")
        if tenant_required and not p.tenant_id:
            return None, _err(400, "invalid_request_error", "x-msn-tenant-id is required")
        return p.tenant_id, None

    def deployment_rows() -> list[dict[str, Any]]:
        configured = gw.catalog.configured
        rows = []
        for c in gw.catalog.all_candidates():
            b = gw.breakers.get(c.provider.id)
            price = gw.cfg.prices.get(c.id) or (gw.cfg.prices.get(c.logical) if c.logical else None)
            rows.append({
                "id": c.id, "provider": c.provider.id, "provider_kind": c.provider.kind, "model": c.deployment.model,
                "logical_model": c.logical, "mode": gw.catalog.mode_of(c), "region": c.provider.region,
                "zdr": c.provider.zdr, "posture": c.posture, "enabled": c.provider.enabled,
                "configured": configured is None or c.provider.id in configured,
                "tiers": sorted(n for n in gw.catalog.names_matching(c) if n in gw.cfg.tiers),
                "context_window": gw.cfg.models[c.logical].context_window if c.logical else None,
                "price": price.model_dump() if price else None,
                "health": {"state": b.state, "trips": b.trips, "consecutive_transient": b.consecutive_transient,
                           "open_until": dt.datetime.fromtimestamp(b.open_until, tz=dt.UTC).isoformat() if b.state == "open" else None,
                           "last_reason": b.last_reason or None,
                           "status": "unconfigured" if not (configured is None or c.provider.id in configured) or not c.provider.enabled
                           else {"closed": "healthy", "half_open": "degraded", "open": "down"}[b.state]},
            })
        return rows

    @r.get("/deployments")
    async def deployments(request: Request, since_hours: int = 24) -> Any:
        tenant, err = service(request, tenant_required=False)
        if err:
            return err
        out: dict[str, Any] = {
            "providers": [{"id": p.id, "kind": p.kind, "region": p.region, "zdr": p.zdr, "posture": p.effective_posture,
                           "enabled": p.enabled, "configured": gw.catalog.configured is None or p.id in gw.catalog.configured}
                          for p in gw.cfg.providers],
            "deployments": deployment_rows(),
            "tiers": {k: list(v) for k, v in gw.cfg.tiers.items()},
            "aliases": dict(gw.cfg.model_aliases),
        }
        if tenant:
            base = gw.tenant_policy(tenant) or gw.cfg.default_tenant
            active = await gw.overrides.active(tenant)
            out["effective_tiers"] = describe_tiers(gw.cfg, base, active.override if active else None, gw.catalog.configured)
            since = _since(gw, since_hours)
            out["stats"] = [asdict(s) for s in summarize(await gw.ledger.recent(tenant, since))]
            out["override_version"] = active.version if active else 0
        return out

    @r.get("/routing")
    async def get_routing(request: Request) -> Any:
        tenant, err = service(request)
        if err:
            return err
        assert tenant is not None
        base = gw.tenant_policy(tenant) or gw.cfg.default_tenant
        active = await gw.overrides.active(tenant)
        return {
            "tenant_id": tenant,
            "active": None if active is None else {
                "version": active.version, "override": active.override.model_dump(mode="json"),
                "hash": override_hash(active.override), "applied_by": active.applied_by, "created_at": active.created_at,
                "change_id": active.change_id, "approval_id": active.approval_id},
            "base": {"tiers": {k: list(v) for k, v in gw.cfg.tiers.items()}, "policy": base.model_dump(mode="json")},
            "effective": describe_tiers(gw.cfg, base, active.override if active else None, gw.catalog.configured),
        }

    async def _validate(tenant: str, body: Any) -> tuple[Any, list[str], list[str]]:
        o, errors = parse_override(body)
        if o is None:
            return None, errors, []
        base = gw.tenant_policy(tenant) or gw.cfg.default_tenant
        errs, warns = validate_override(gw.cfg, base, o, gw.catalog.configured)
        return o, errs, warns

    @r.post("/routing/validate")
    async def validate(request: Request) -> Any:
        tenant, err = service(request)
        if err:
            return err
        assert tenant is not None
        body = await request.json()
        o, errors, warnings = await _validate(tenant, body.get("override") if isinstance(body, dict) and "override" in body else body)
        base = gw.tenant_policy(tenant) or gw.cfg.default_tenant
        return {"ok": not errors, "errors": errors, "warnings": warnings,
                "hash": override_hash(o) if o is not None else None,
                "effective": describe_tiers(gw.cfg, base, o, gw.catalog.configured) if o is not None and not errors else None}

    @r.put("/routing")
    async def put_routing(request: Request) -> Any:
        tenant, err = service(request)
        if err:
            return err
        assert tenant is not None
        body = await request.json()
        if not isinstance(body, dict) or "override" not in body or not isinstance(body.get("applied_by"), str) or not body["applied_by"]:
            return _err(400, "invalid_request_error", "body must be {override, applied_by, expected_version?, change_id?, approval_id?}")
        o, errors, warnings = await _validate(tenant, body["override"])
        if errors or o is None:
            return _err(422, "invalid_override", "routing override is invalid", errors=errors)
        ev = body.get("expected_version")
        if ev is not None and not isinstance(ev, int):
            return _err(400, "invalid_request_error", "expected_version must be an integer")
        try:
            a = await gw.overrides.put(tenant, o, applied_by=body["applied_by"], expected_version=ev,
                                       change_id=body.get("change_id"), approval_id=body.get("approval_id"))
        except VersionConflict as e:
            return _err(409, "conflict", f"routing changed concurrently: active version is {e.current}", current_version=e.current)
        return {"version": a.version, "hash": override_hash(a.override), "warnings": warnings, "created_at": a.created_at}

    @r.get("/usage/summary")
    async def usage_summary(request: Request, since_hours: int = 24) -> Any:
        tenant, err = service(request)
        if err:
            return err
        assert tenant is not None
        since = _since(gw, since_hours)
        return {"since": since, "deployments": [asdict(s) for s in summarize(await gw.ledger.recent(tenant, since))]}

    # ------------------------------------------------------------------ provider credentials
    def creds_or_err() -> Any:
        return gw.credentials if gw.credentials is not None else _err(503, "unavailable", "credential store not configured")

    async def provider_views(tenant: str) -> list[dict[str, Any]]:
        cs = gw.credentials
        recs = {x.provider_id: x for x in (await cs.store.list(tenant) if cs else [])}
        base = {p.id: p for p in gw.cfg.providers}
        return [view(recs.get(pid), pid, base.get(pid)) for pid in sorted(set(base) | set(recs))]

    async def one(tenant: str, pid: str) -> dict[str, Any]:
        return next((v for v in await provider_views(tenant) if v["providerId"] == pid), view(None, pid, None))

    def audit(tenant: str, action: str, pid: str, actor: str, extra: dict[str, Any] | None = None) -> Any:
        from .metering import envelope as ev

        return gw.events.emit(ev("model.provider_credential_changed", tenant, {"provider_id": pid, "action": action,
                                                                              "actor": actor, **(extra or {})},
                                 task_id=None, correlation_id=None, now=dt.datetime.fromtimestamp(gw.clock(), tz=dt.UTC)))

    async def body_of(request: Request) -> dict[str, Any] | JSONResponse:
        try:
            b = await request.json()
        except ValueError:
            return _err(400, "invalid_request_error", "body must be JSON")
        return b if isinstance(b, dict) else _err(400, "invalid_request_error", "body must be a JSON object")

    @r.get("/providers")
    async def providers(request: Request) -> Any:
        tenant, err = service(request)
        if err:
            return err
        assert tenant is not None
        return {"providers": await provider_views(tenant), "kinds": list(KINDS)}

    @r.put("/providers/{pid}")
    async def put_provider(pid: str, request: Request) -> Any:
        tenant, err = service(request)
        if err:
            return err
        cs = creds_or_err()
        if isinstance(cs, JSONResponse):
            return cs
        b = await body_of(request)
        if isinstance(b, JSONResponse):
            return b
        actor = b.get("actor")
        if not isinstance(actor, str) or not actor:
            return _err(400, "invalid_request_error", "actor is required")
        base = next((p for p in gw.cfg.providers if p.id == pid), None)
        kind = b.get("kind") or (base.kind if base else None)
        if base is not None and kind != base.kind:
            return _err(422, "invalid_credential", f"provider {pid} is a {base.kind} provider")
        try:
            await cs.set(tenant, pid, kind=str(kind), api_base=b.get("api_base"), region=b.get("region"),  # type: ignore[arg-type]
                         enabled=bool(b.get("enabled", True)), secret=b.get("secret"), actor=actor, pending=bool(b.get("pending")))
        except CredentialError as e:
            return _err(422, "invalid_credential", str(e))
        await audit(tenant, "set_pending" if b.get("pending") else "set", pid, actor, {"kind": kind})  # type: ignore[arg-type]
        return await one(tenant, pid)  # type: ignore[arg-type]

    @r.post("/providers/{pid}/{action}")
    async def provider_action(pid: str, action: str, request: Request) -> Any:
        tenant, err = service(request)
        if err:
            return err
        assert tenant is not None
        cs = creds_or_err()
        if isinstance(cs, JSONResponse):
            return cs
        b = await body_of(request)
        if isinstance(b, JSONResponse):
            return b
        actor = str(b.get("actor") or "system")
        try:
            if action == "clear":
                await cs.clear(tenant, pid, actor=actor, pending=bool(b.get("pending")))
            elif action == "activate":
                if not isinstance(b.get("version"), int):
                    return _err(400, "invalid_request_error", "version (int) is required")
                await cs.activate(tenant, pid, version=b["version"], actor=actor,
                                  approval_id=str(b.get("approval_id") or "") or None)
            elif action == "discard":
                await cs.discard(tenant, pid, actor)
            elif action == "approval":
                await cs.attach_approval(tenant, pid, str(b.get("approval_id") or ""))
                return await one(tenant, pid)
            elif action == "test":
                return await test_provider(tenant, pid)
            else:
                return _err(404, "not_found_error", f"unknown action {action}")
        except CredentialError as e:
            return _err(409 if "pending" in str(e) else 422, "invalid_credential", str(e))
        await audit(tenant, action + ("_pending" if b.get("pending") else ""), pid, actor)
        views = [v for v in await provider_views(tenant) if v["providerId"] == pid]
        return views[0] if views else {"providerId": pid, "deleted": True}

    async def test_provider(tenant: str, pid: str) -> Any:
        rt = await gw.runtime(tenant)
        deps = [c for c in rt.catalog.all_candidates() if c.provider.id == pid and rt.catalog.mode_of(c) == "chat"]
        configured = rt.catalog.configured is None or pid in rt.catalog.configured
        t0 = time.monotonic()
        if not deps:
            result = {"ok": False, "detail": "no chat deployment is configured for this provider", "latencyMs": 0, "at": now_iso()}
        elif not configured:
            result = {"ok": False, "detail": "no credential (stored or env) for this provider", "latencyMs": 0, "at": now_iso()}
        else:
            try:
                await gw.provider_tester(rt.router, deps[0].id)
                result = {"ok": True, "detail": f"{deps[0].id} answered", "latencyMs": int((time.monotonic() - t0) * 1000), "at": now_iso()}
            except Exception as e:  # noqa: BLE001 - report, never raise; the message never contains the key
                msg = str(getattr(e, "message", None) or e).replace("\n", " ")[:300]
                result = {"ok": False, "detail": f"{type(e).__name__}: {msg}", "latencyMs": int((time.monotonic() - t0) * 1000), "at": now_iso()}
        if gw.credentials is not None:
            base = next((p for p in gw.cfg.providers if p.id == pid), None)
            await gw.credentials.record_test(tenant, pid, result, kind=base.kind if base else "openai",
                                             enabled=base.enabled if base else False)
        v = await one(tenant, pid)
        return {**v, "lastTest": result}

    # ------------------------------------------------------------------ prompt log (opt-in, promptlog.py)
    async def tenant_policy_of(tenant: str) -> TenantPolicy:
        base = gw.tenant_policy(tenant) or gw.cfg.default_tenant
        active = await gw.overrides.active(tenant)
        return effective_policy(base, active.override if active else None)

    def prompt_log_or_err() -> Any:
        return gw.prompt_log if gw.prompt_log is not None else _err(503, "unavailable", "prompt log is not configured")

    @r.get("/prompt-log/settings")
    async def get_prompt_log_settings(request: Request) -> Any:
        tenant, err = service(request)
        if err:
            return err
        assert tenant is not None
        pl = prompt_log_or_err()
        if isinstance(pl, JSONResponse):
            return pl
        pol = await tenant_policy_of(tenant)
        eff = await pl.effective(tenant, pol)
        return {"tenant_id": tenant, "zdr_required": pol.zdr_required, "max_context_tokens": pol.max_context_tokens,
                "char_cap": char_cap(eff.policy, pol), **eff.as_dict()}

    @r.put("/prompt-log/settings")
    async def put_prompt_log_settings(request: Request) -> Any:
        tenant, err = service(request)
        if err:
            return err
        assert tenant is not None
        pl = prompt_log_or_err()
        if isinstance(pl, JSONResponse):
            return pl
        b = await body_of(request)
        if isinstance(b, JSONResponse):
            return b
        actor = b.pop("actor", None)
        if not isinstance(actor, str) or not actor:
            return _err(400, "invalid_request_error", "actor is required")
        try:
            p = PromptLogPolicy.model_validate(b)
        except ValidationError as e:
            return _err(422, "invalid_settings", "prompt log settings are invalid",
                        errors=[f"{'.'.join(str(x) for x in d['loc'])}: {d['msg']}" for d in e.errors()])
        pol = await tenant_policy_of(tenant)
        try:
            eff = await pl.put_settings(tenant, pol, p, actor)
        except PromptLogRefused as e:
            return _err(409, "zdr_required", str(e))
        await audit_event(tenant, "model.prompt_log_settings_changed",
                          {"actor": actor, **p.model_dump(mode="json")})
        return {"tenant_id": tenant, "zdr_required": pol.zdr_required, "max_context_tokens": pol.max_context_tokens,
                "char_cap": char_cap(eff.policy, pol), **eff.as_dict()}

    @r.get("/prompt-logs")
    async def list_prompt_logs(request: Request, task_id: str | None = None, run_id: str | None = None,
                               trace_id: str | None = None, request_id: str | None = None, project_id: str | None = None,
                               since_hours: int | None = None, before: str | None = None, limit: int = 50) -> Any:
        tenant, err = service(request)
        if err:
            return err
        assert tenant is not None
        pl = prompt_log_or_err()
        if isinstance(pl, JSONResponse):
            return pl
        q = PromptLogQuery(task_id=task_id, run_id=run_id, trace_id=trace_id.lower() if trace_id else None,
                           request_id=request_id, project_id=project_id,
                           since=_since(gw, since_hours) if since_hours else None, before=before, limit=query_limit(limit))
        rows = await pl.store.query(tenant, q)
        return {"items": [x.meta() for x in rows],
                "next_before": rows[-1].created_at if len(rows) == q.limit else None}

    @r.get("/prompt-logs/{log_id}")
    async def get_prompt_log(log_id: str, request: Request) -> Any:
        tenant, err = service(request)
        if err:
            return err
        assert tenant is not None
        pl = prompt_log_or_err()
        if isinstance(pl, JSONResponse):
            return pl
        row = await pl.store.get(tenant, log_id)
        if row is None:
            return _err(404, "not_found_error", "prompt log entry not found (or expired)")
        try:
            content = pl.open(row)
        except Exception:  # noqa: BLE001 - wrong/rotated-away KEK: metadata only
            return _err(500, "decrypt_failed", "prompt log entry cannot be decrypted with the configured keys")
        usage = await usage_by_request(gw.ledger, tenant, row.request_id)
        await audit_event(tenant, "model.prompt_log_viewed", {"log_id": log_id, "request_id": row.request_id,
                                                              "viewer": request.headers.get("x-msn-actor", "")[:128]})
        return {**row.meta(), "request": content.get("request"), "completion": content.get("completion"),
                "usage": asdict(usage) if usage else None}

    # ------------------------------------------------------------------ model comparison & quality (modelstats.py)
    def price_of(dep_id: str, logical: str | None) -> dict[str, Any] | None:
        p = gw.cfg.prices.get(dep_id) or (gw.cfg.prices.get(logical) if logical else None)
        return p.model_dump() if p else None

    @r.get("/models/comparison")
    async def models_comparison(request: Request, since_hours: int = 168, group_by: str = "deployment",
                                suite: str | None = None) -> Any:
        tenant, err = service(request)
        if err:
            return err
        assert tenant is not None
        if group_by not in ("deployment", "logical_model"):
            return _err(400, "invalid_request_error", "group_by must be deployment or logical_model")
        since = _since(gw, since_hours)
        rows = await gw.ledger.recent(tenant, since, 50_000)
        task_ids = sorted({x.task_id for x in rows if x.task_id})
        try:
            outcomes = await gw.task_outcomes.outcomes(tenant, task_ids)
            outcomes_ok = True
        except Exception:  # noqa: BLE001 - outcomes unavailable: per-task figures are omitted, not guessed
            outcomes, outcomes_ok = {}, False
        tq, gq = await gw.quality.latest(tenant), await gw.quality.latest(GLOBAL_TENANT)
        out = []
        for m in compare(rows, outcomes, group_by):  # type: ignore[arg-type]
            logical = m.logical_model if group_by == "deployment" else m.model
            dep = m.model if group_by == "deployment" else None
            q = quality_for(dep or m.model, logical, tq, gq, suite)
            m.quality = q.as_dict() if q else None
            m.price = price_of(dep, logical) if dep else (price_of("", logical) if logical else None)
            out.append(asdict(m))
        return {"tenant_id": tenant, "since": since, "group_by": group_by, "calls_considered": len(rows),
                "task_outcomes_available": outcomes_ok, "models": out}

    @r.post("/models/quality")
    async def ingest_quality(request: Request) -> Any:
        tenant, err = service(request, tenant_required=False)
        if err:
            return err
        b = await body_of(request)
        if isinstance(b, JSONResponse):
            return b
        try:
            ing = QualityIngest.model_validate(b)
        except ValidationError as e:
            return _err(422, "invalid_quality_report", "quality report is invalid",
                        errors=[f"{'.'.join(str(x) for x in d['loc'])}: {d['msg']}" for d in e.errors()])
        scope = tenant or GLOBAL_TENANT
        measured = (ing.measured_at or dt.datetime.fromtimestamp(gw.clock(), tz=dt.UTC)).astimezone(dt.UTC)
        at = measured.isoformat().replace("+00:00", "Z")
        known = {c.id for c in gw.catalog.all_candidates()} | set(gw.cfg.models)
        recs = [QualityRecord(scope, s.model, ing.suite, s.score, ing.source, at, ing.run_id, s.samples, s.pass_rate,
                              dict(s.metrics)) for s in ing.scores]
        await gw.quality.add(recs)
        return JSONResponse({"stored": len(recs), "scope": "global" if scope == GLOBAL_TENANT else "tenant",
                             "suite": ing.suite, "measured_at": at,
                             "unknown_models": sorted({s.model for s in ing.scores} - known)}, status_code=201)

    @r.get("/models/scores")
    async def model_scores(request: Request, since_hours: int = 168, suite: str | None = None) -> Any:
        """Price + quality (+ observed reliability when a tenant is given) per chat deployment — for the Go router."""
        tenant, err = service(request, tenant_required=False)
        if err:
            return err
        gq = await gw.quality.latest(GLOBAL_TENANT)
        tq = await gw.quality.latest(tenant) if tenant else []
        observed: dict[str, Any] = {}
        if tenant:
            for m in compare(await gw.ledger.recent(tenant, _since(gw, since_hours), 50_000), {}):
                observed[m.model] = {"calls": m.calls, "success_rate": m.success_rate, "p50_ms": m.p50_ms,
                                     "p95_ms": m.p95_ms, "cost_per_call": m.cost_per_call}
        models = []
        for c in gw.catalog.all_candidates():
            if gw.catalog.mode_of(c) != "chat":
                continue
            q = quality_for(c.id, c.logical, tq, gq, suite)
            models.append({"model": c.id, "logical_model": c.logical, "provider": c.provider.id, "zdr": c.provider.zdr,
                           "posture": c.posture,
                           "tiers": sorted(n for n in gw.catalog.names_matching(c) if n in gw.cfg.tiers),
                           "configured": gw.catalog.configured is None or c.provider.id in gw.catalog.configured,
                           "price": price_of(c.id, c.logical), "quality": q.as_dict() if q else None,
                           "observed": observed.get(c.id)})
        return {"tenant_id": tenant, "generated_at": now_iso(), "models": models}

    async def audit_event(tenant: str, event_type: str, payload: dict[str, Any]) -> Any:
        from .metering import envelope as ev

        return await gw.events.emit(ev(event_type, tenant, payload, task_id=None, correlation_id=None,
                                       now=dt.datetime.fromtimestamp(gw.clock(), tz=dt.UTC)))

    return r
