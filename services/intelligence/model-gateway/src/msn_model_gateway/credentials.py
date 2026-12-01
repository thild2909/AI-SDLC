"""Provider credentials (docs/modules/context-models.md "Provider credentials"): per-tenant provider settings + API
keys, encrypted at rest (envelope.py), write-only (views expose `hasCredential` + timestamps, never the key), with an
optional PENDING change that only takes effect when the platform activates it after an Inbox approval (prod).

Runtime: the gateway builds a per-tenant runtime (provider configs + LiteLLM model list) where a stored, enabled
credential wins over the provider's env key (`api_key_env`), else the env key applies (fallback). `bedrock` stores a
structured secret `{accessKeyId, secretAccessKey}` (+ region); `ollama` needs none; `azure` requires `api_base`.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import json
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Any, Literal, Protocol

import structlog

from .config import GatewayConfig, ProviderConfig
from .envelope import Keyring, open_envelope, seal

log = structlog.get_logger(__name__)
CredentialKind = Literal["anthropic", "openai", "deepseek", "gemini", "mistral", "azure", "bedrock", "ollama", "openrouter",
                         "groq", "xai"]
KINDS: tuple[str, ...] = ("anthropic", "openai", "deepseek", "gemini", "mistral", "azure", "bedrock", "ollama", "openrouter",
                          "groq", "xai")
NO_SECRET_KINDS = frozenset({"ollama"})


class CredentialError(ValueError):
    pass


@dataclass(frozen=True)
class Pending:
    op: Literal["set", "clear"]
    version: int
    requested_by: str
    requested_at: str
    kind: str
    api_base: str | None = None
    region: str | None = None
    enabled: bool = True
    envelope: dict[str, Any] | None = None
    approval_id: str | None = None


@dataclass(frozen=True)
class ProviderRecord:
    tenant_id: str
    provider_id: str
    kind: str
    api_base: str | None
    region: str | None
    enabled: bool
    envelope: dict[str, Any] | None
    credential_updated_at: str | None
    credential_updated_by: str | None
    version: int
    updated_by: str
    pending: Pending | None = None
    last_test: dict[str, Any] | None = None


def purpose(provider_id: str) -> str:
    return f"model-provider:{provider_id}"


def normalize_secret(kind: str, secret: Any) -> str | None:
    """Validate the secret shape for the kind → canonical string to encrypt (JSON for bedrock)."""
    if kind in NO_SECRET_KINDS:
        if secret not in (None, ""):
            raise CredentialError(f"{kind} needs no secret")
        return None
    if kind == "bedrock":
        if not isinstance(secret, dict) or not all(isinstance(secret.get(k), str) and secret.get(k) for k in ("accessKeyId", "secretAccessKey")):
            raise CredentialError("bedrock needs a structured secret {accessKeyId, secretAccessKey}")
        return json.dumps({"accessKeyId": secret["accessKeyId"], "secretAccessKey": secret["secretAccessKey"]}, sort_keys=True)
    if not isinstance(secret, str) or len(secret.strip()) < 8 or len(secret) > 4096:
        raise CredentialError(f"{kind} needs an API key string (8..4096 chars)")
    return secret.strip()


def validate_settings(kind: str, api_base: str | None, region: str | None) -> None:
    if kind not in KINDS:
        raise CredentialError(f"unsupported provider kind '{kind}'")
    if kind == "azure" and not api_base:
        raise CredentialError("azure needs apiBase")
    if kind == "bedrock" and not region:
        raise CredentialError("bedrock needs region")
    if api_base is not None and not (api_base.startswith("https://") or api_base.startswith("http://")):
        raise CredentialError("apiBase must be an http(s) URL")


def now_iso() -> str:
    return dt.datetime.now(dt.UTC).isoformat().replace("+00:00", "Z")


def view(r: ProviderRecord | None, provider_id: str, base: ProviderConfig | None) -> dict[str, Any]:
    """`ProviderView` of the binding contract (+ `pendingApproval` filled by the platform from `pending`)."""
    kind = r.kind if r else (base.kind if base else "openai")
    return {
        "providerId": provider_id, "kind": kind,
        "apiBase": (r.api_base if r and r.api_base else (base.api_base if base else None)),
        "region": (r.region if r and r.region else (base.region if base else None)),
        "enabled": r.enabled if r else (base.enabled if base else False),
        "hasCredential": bool(r and (r.envelope is not None or r.kind in NO_SECRET_KINDS)),
        "credentialUpdatedAt": r.credential_updated_at if r else None,
        "lastTest": r.last_test if r else None,
        "pending": None if not r or not r.pending else {
            "op": r.pending.op, "version": r.pending.version, "requestedBy": r.pending.requested_by,
            "requestedAt": r.pending.requested_at, "approvalId": r.pending.approval_id},
        "source": "store" if r and r.envelope is not None else ("env" if base and base.api_key_env else "none"),
        "version": r.version if r else 0,
    }


# ---------------------------------------------------------------- stores
class CredentialStore(Protocol):
    async def list(self, tenant_id: str) -> list[ProviderRecord]: ...
    async def get(self, tenant_id: str, provider_id: str) -> ProviderRecord | None: ...
    async def save(self, r: ProviderRecord) -> None: ...
    async def delete(self, tenant_id: str, provider_id: str) -> None: ...


class InMemoryCredentialStore:
    def __init__(self) -> None:
        self.rows: dict[tuple[str, str], ProviderRecord] = {}

    async def list(self, tenant_id: str) -> list[ProviderRecord]:
        return sorted((r for (t, _), r in self.rows.items() if t == tenant_id), key=lambda r: r.provider_id)

    async def get(self, tenant_id: str, provider_id: str) -> ProviderRecord | None:
        return self.rows.get((tenant_id, provider_id))

    async def save(self, r: ProviderRecord) -> None:
        self.rows[(r.tenant_id, r.provider_id)] = r

    async def delete(self, tenant_id: str, provider_id: str) -> None:
        self.rows.pop((tenant_id, provider_id), None)


class PgCredentialStore:
    COLS = ("tenant_id, provider_id, kind, api_base, region, enabled, envelope, key_kid, credential_updated_at, "
            "credential_updated_by, version, pending, last_test, updated_by")

    def __init__(self, url: str) -> None:
        from .persistence import _Pg

        self.pg = _Pg(url)
        self._lock = threading.Lock()

    @staticmethod
    def _rec(r: dict[str, Any]) -> ProviderRecord:
        ts = lambda v: v.isoformat().replace("+00:00", "Z") if hasattr(v, "isoformat") else v  # noqa: E731
        p = r["pending"]
        return ProviderRecord(r["tenant_id"], r["provider_id"], r["kind"], r["api_base"], r["region"], r["enabled"], r["envelope"],
                              ts(r["credential_updated_at"]), r["credential_updated_by"], int(r["version"]), r["updated_by"],
                              Pending(**p) if p else None, r["last_test"])

    def _list(self, tenant_id: str) -> list[ProviderRecord]:
        with self.pg.tenant_tx(tenant_id) as c:
            return [self._rec(dict(x)) for x in c.execute(f"SELECT {self.COLS} FROM llm.provider_credentials ORDER BY provider_id").fetchall()]

    async def list(self, tenant_id: str) -> list[ProviderRecord]:
        return await asyncio.to_thread(self._list, tenant_id)

    async def get(self, tenant_id: str, provider_id: str) -> ProviderRecord | None:
        return next((r for r in await self.list(tenant_id) if r.provider_id == provider_id), None)

    def _save(self, r: ProviderRecord) -> None:
        j = lambda v: json.dumps(v) if v is not None else None  # noqa: E731
        pend = j(None if r.pending is None else r.pending.__dict__)
        with self.pg.tenant_tx(r.tenant_id) as c:
            c.execute(
                f"INSERT INTO llm.provider_credentials ({self.COLS}) VALUES (%s,%s,%s,%s,%s,%s,%s::jsonb,%s,%s,%s,%s,%s::jsonb,%s::jsonb,%s) "
                "ON CONFLICT (tenant_id, provider_id) DO UPDATE SET kind = EXCLUDED.kind, api_base = EXCLUDED.api_base, "
                "region = EXCLUDED.region, enabled = EXCLUDED.enabled, envelope = EXCLUDED.envelope, key_kid = EXCLUDED.key_kid, "
                "credential_updated_at = EXCLUDED.credential_updated_at, credential_updated_by = EXCLUDED.credential_updated_by, "
                "version = EXCLUDED.version, pending = EXCLUDED.pending, last_test = EXCLUDED.last_test, "
                "updated_by = EXCLUDED.updated_by, updated_at = now()",
                (r.tenant_id, r.provider_id, r.kind, r.api_base, r.region, r.enabled, j(r.envelope),
                 r.envelope.get("kid") if r.envelope else None, r.credential_updated_at, r.credential_updated_by, r.version,
                 pend, j(r.last_test), r.updated_by))

    async def save(self, r: ProviderRecord) -> None:
        await asyncio.to_thread(self._save, r)

    def _delete(self, tenant_id: str, provider_id: str) -> None:
        with self.pg.tenant_tx(tenant_id) as c:
            c.execute("DELETE FROM llm.provider_credentials WHERE provider_id = %s", (provider_id,))

    async def delete(self, tenant_id: str, provider_id: str) -> None:
        await asyncio.to_thread(self._delete, tenant_id, provider_id)

    async def close(self) -> None:
        self.pg.close()


# ---------------------------------------------------------------- service (used by the admin API + gateway runtime)
@dataclass
class CredentialService:
    store: CredentialStore
    ring: Keyring
    ttl_s: float = 30.0
    clock: Callable[[], float] = time.monotonic
    #: staging/prod: a pending change is activated only with an Inbox approval id (attached or passed on activate).
    require_approval: bool = False
    _cache: dict[str, tuple[float, list[ProviderRecord]]] = field(default_factory=dict)

    async def records(self, tenant_id: str) -> list[ProviderRecord]:
        hit = self._cache.get(tenant_id)
        if hit and self.clock() - hit[0] < self.ttl_s:
            return hit[1]
        try:
            rows = await self.store.list(tenant_id)
        except Exception as e:  # noqa: BLE001 - store down: last known credentials (or env only)
            log.warning("credential store unavailable", tenant=tenant_id, error=str(e)[:200])
            return hit[1] if hit else []
        self._cache[tenant_id] = (self.clock(), rows)
        return rows

    def invalidate(self, tenant_id: str) -> None:
        self._cache.pop(tenant_id, None)

    async def set(self, tenant_id: str, provider_id: str, *, kind: str, api_base: str | None, region: str | None,
                  enabled: bool, secret: Any, actor: str, pending: bool, approval_id: str | None = None) -> ProviderRecord:
        validate_settings(kind, api_base, region)
        plain = normalize_secret(kind, secret)
        env = seal(self.ring, tenant_id, purpose(provider_id), plain) if plain is not None else None
        cur = await self.store.get(tenant_id, provider_id)
        version = (cur.version + 1) if cur else 1
        if pending:
            p = Pending("set", version, actor, now_iso(), kind, api_base, region, enabled, env, approval_id)
            rec = replace(cur, pending=p, updated_by=actor) if cur else ProviderRecord(
                tenant_id, provider_id, kind, api_base, region, False, None, None, None, 1, actor, p, None)
        else:
            rec = ProviderRecord(tenant_id, provider_id, kind, api_base, region, enabled, env, now_iso(), actor, version, actor,
                                 None, cur.last_test if cur else None)
        await self.store.save(rec)
        self.invalidate(tenant_id)
        return rec

    async def clear(self, tenant_id: str, provider_id: str, *, actor: str, pending: bool, approval_id: str | None = None) -> ProviderRecord | None:
        cur = await self.store.get(tenant_id, provider_id)
        if cur is None:
            raise CredentialError(f"no stored credential for provider '{provider_id}'")
        if pending:
            rec = replace(cur, pending=Pending("clear", cur.version + 1, actor, now_iso(), cur.kind, cur.api_base, cur.region,
                                               cur.enabled, None, approval_id), updated_by=actor)
        else:
            rec = replace(cur, envelope=None, credential_updated_at=now_iso(), credential_updated_by=actor,
                          version=cur.version + 1, pending=None, updated_by=actor)
        await self.store.save(rec)
        self.invalidate(tenant_id)
        return rec

    async def attach_approval(self, tenant_id: str, provider_id: str, approval_id: str) -> ProviderRecord:
        cur = await self.store.get(tenant_id, provider_id)
        if cur is None or cur.pending is None:
            raise CredentialError("no pending change")
        rec = replace(cur, pending=replace(cur.pending, approval_id=approval_id))
        await self.store.save(rec)
        return rec

    async def activate(self, tenant_id: str, provider_id: str, *, version: int, actor: str,
                       approval_id: str | None = None) -> ProviderRecord:
        cur = await self.store.get(tenant_id, provider_id)
        if cur is None or cur.pending is None:
            raise CredentialError("no pending change")
        p = cur.pending
        if p.version != version:
            raise CredentialError(f"pending change is version {p.version}, not {version}")
        if approval_id and p.approval_id and approval_id != p.approval_id:
            raise CredentialError(f"approval_id does not match the one attached to the pending change ({p.approval_id})")
        if self.require_approval and not (p.approval_id or approval_id):
            raise CredentialError("pending change has no approval_id: activation requires an approved Inbox item "
                                  "in staging/prod")
        if p.op == "clear":
            rec = replace(cur, envelope=None, credential_updated_at=now_iso(), credential_updated_by=actor, version=p.version,
                          pending=None, updated_by=actor)
        else:
            rec = ProviderRecord(tenant_id, provider_id, p.kind, p.api_base, p.region, p.enabled, p.envelope, now_iso(), actor,
                                 p.version, actor, None, cur.last_test)
        await self.store.save(rec)
        self.invalidate(tenant_id)
        return rec

    async def discard(self, tenant_id: str, provider_id: str, actor: str) -> ProviderRecord | None:
        cur = await self.store.get(tenant_id, provider_id)
        if cur is None or cur.pending is None:
            return cur
        if cur.envelope is None and cur.credential_updated_at is None and cur.pending.op == "set":
            await self.store.delete(tenant_id, provider_id)  # never active: nothing to keep
            self.invalidate(tenant_id)
            return None
        rec = replace(cur, pending=None, updated_by=actor)
        await self.store.save(rec)
        self.invalidate(tenant_id)
        return rec

    async def record_test(self, tenant_id: str, provider_id: str, result: dict[str, Any], *, kind: str = "openai",
                          enabled: bool = True, actor: str = "system:test") -> None:
        """Persist the last test result. Env-only providers get a settings-only row (no credential, never applied to
        the runtime: `apply_credentials` skips rows that were never activated)."""
        cur = await self.store.get(tenant_id, provider_id)
        if cur is None:
            cur = ProviderRecord(tenant_id, provider_id, kind, None, None, enabled, None, None, None, 1, actor, None, None)
        await self.store.save(replace(cur, last_test=result))
        self.invalidate(tenant_id)

    def secret(self, r: ProviderRecord) -> Any:
        if r.envelope is None:
            return None
        plain = open_envelope(self.ring, r.tenant_id, purpose(r.provider_id), r.envelope)
        return json.loads(plain) if r.kind == "bedrock" else plain


def apply_credentials(cfg: GatewayConfig, records: list[ProviderRecord], creds: CredentialService,
                      environ: dict[str, str]) -> tuple[GatewayConfig, dict[str, str], set[str]]:
    """(cfg with stored provider settings, environ overlay with stored keys, provider ids with a stored credential).
    A stored, enabled credential wins over the env key; providers absent from the config are added (no models until the
    routing config declares deployments for them)."""
    providers = {p.id: p for p in cfg.providers}
    env = dict(environ)
    stored: set[str] = set()
    for r in records:
        if r.envelope is None and r.credential_updated_at is None:
            continue  # only a pending change so far: nothing is in effect yet
        base = providers.get(r.provider_id)
        upd: dict[str, Any] = {}
        if r.api_base:
            upd["api_base"] = r.api_base
        if r.region:
            upd["region"] = r.region
        if base is None:
            p = ProviderConfig(id=r.provider_id, kind=r.kind, api_base=r.api_base, region=r.region, enabled=r.enabled,  # type: ignore[arg-type]
                               api_key_env=f"MSN_STORED_KEY_{r.provider_id.upper().replace('-', '_')}" if r.kind not in ("bedrock", "ollama") else None)
        else:
            p = base.model_copy(update={**upd, "enabled": base.enabled and r.enabled})
        try:
            secret = creds.secret(r) if r.enabled else None
        except Exception as e:  # noqa: BLE001 - undecryptable (wrong KEK): fall back to env, loudly
            log.error("stored provider credential cannot be decrypted; env fallback", provider=r.provider_id, error=str(e)[:200])
            secret = None
        if secret is not None:
            stored.add(r.provider_id)
            if r.kind == "bedrock":
                p = p.model_copy(update={"aws_region_name": r.region or p.aws_region_name, "litellm_params": {
                    **p.litellm_params, "aws_access_key_id": secret["accessKeyId"], "aws_secret_access_key": secret["secretAccessKey"]}})
            else:
                if not p.api_key_env:
                    p = p.model_copy(update={"api_key_env": f"MSN_STORED_KEY_{r.provider_id.upper().replace('-', '_')}"})
                env[p.api_key_env] = secret  # type: ignore[index]
        providers[r.provider_id] = p
    return cfg.model_copy(update={"providers": tuple(providers.values())}), env, stored
