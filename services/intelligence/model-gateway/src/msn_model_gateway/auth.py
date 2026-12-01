"""Caller authentication (docs/04 §6 "model relay", §7 "token per session, TTL ≤ 1h").

- Platform services: static service bearer token (`Authorization: Bearer …`); the tenant comes from `x-msn-tenant-id`
  (required for inference) and the task from `x-msn-task-id`. Only services may mint session tokens.
- Sandbox relay (agent CLIs in the Go harness): short-lived HMAC session token scoped to (tenant, task, session,
  models), presented as `Authorization: Bearer msn_mst.…` (ANTHROPIC_AUTH_TOKEN), `x-api-key` (ANTHROPIC_API_KEY) or
  Basic. Sessions may only POST to the inference endpoints; provider keys never enter the sandbox.

Token format: `msn_mst.<b64url(JSON claims)>.<b64url(HMAC-SHA256("msn_mst." + claims))>`.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import re
from dataclasses import dataclass, field
from typing import Any

SESSION_TOKEN_PREFIX = "msn_mst"
SESSION_TOKEN_AUD = "msn-model-gateway"
MAX_TOKEN_TTL_S = 3600
MIN_TOKEN_TTL_S = 60
ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")


class AuthError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


@dataclass(frozen=True)
class Principal:
    kind: str  # "service" | "session"
    identity: str
    tenant_id: str | None = None
    task_id: str | None = None
    session_id: str | None = None
    models: tuple[str, ...] | None = None
    expires_at: int | None = None
    extra: dict[str, Any] = field(default_factory=dict)


def _b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _b64u_dec(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _mac(key: bytes, data: str) -> bytes:
    return hmac.new(key, data.encode(), hashlib.sha256).digest()


def mint_session_token(key: bytes, *, tenant_id: str, task_id: str, session_id: str, ttl_s: int, now_s: int,
                       models: list[str] | None = None) -> tuple[str, int]:
    for name, v in (("tenant_id", tenant_id), ("task_id", task_id), ("session_id", session_id)):
        if not ID_RE.match(v):
            raise ValueError(f"invalid {name}")
    if len(key) < 16:
        raise ValueError("token key must be at least 16 bytes")
    if not (0 < ttl_s <= MAX_TOKEN_TTL_S):
        raise ValueError(f"ttl must be in (0, {MAX_TOKEN_TTL_S}]")
    claims: dict[str, Any] = {"aud": SESSION_TOKEN_AUD, "iat": now_s, "exp": now_s + ttl_s, "tid": tenant_id,
                              "task": task_id, "sid": session_id, "scope": "model.invoke"}
    if models is not None:
        claims["models"] = list(models)
    body = _b64u(json.dumps(claims, separators=(",", ":"), sort_keys=True).encode())
    sig = _b64u(_mac(key, f"{SESSION_TOKEN_PREFIX}.{body}"))
    return f"{SESSION_TOKEN_PREFIX}.{body}.{sig}", claims["exp"]


def verify_session_token(keys: list[bytes], token: str, now_s: int, leeway_s: int = 30) -> dict[str, Any]:
    """Returns claims or raises AuthError(401)."""
    def bad(reason: str) -> AuthError:
        return AuthError(401, "authentication_error", f"invalid session token: {reason}")

    if len(token) > 8192:
        raise bad("token too long")
    parts = token.split(".")
    if len(parts) != 3 or parts[0] != SESSION_TOKEN_PREFIX:
        raise bad("malformed token")
    _, body, sig = parts
    try:
        given = _b64u_dec(sig)
    except (binascii.Error, ValueError):
        raise bad("malformed signature") from None
    if not any(hmac.compare_digest(_mac(k, f"{SESSION_TOKEN_PREFIX}.{body}"), given) for k in keys):
        raise bad("bad signature")
    try:
        claims = json.loads(_b64u_dec(body))
    except (binascii.Error, ValueError):
        raise bad("malformed claims") from None
    if not isinstance(claims, dict):
        raise bad("malformed claims")
    if claims.get("aud") != SESSION_TOKEN_AUD:
        raise bad("wrong audience")
    exp, iat = claims.get("exp"), claims.get("iat")
    if not isinstance(exp, int) or exp + leeway_s <= now_s:
        raise bad("token expired")
    if not isinstance(iat, int) or iat - leeway_s > now_s:
        raise bad("token not yet valid")
    if exp - iat > MAX_TOKEN_TTL_S:
        raise bad("token TTL too long")
    if claims.get("scope") != "model.invoke" or not all(isinstance(claims.get(k), str) and ID_RE.match(claims[k]) for k in ("tid", "task", "sid")):
        raise bad("invalid claims")
    models = claims.get("models")
    if models is not None and (not isinstance(models, list) or not all(isinstance(m, str) for m in models)):
        raise bad("invalid models claim")
    return claims


def credential_from(headers: dict[str, str]) -> str | None:
    """Bearer / Basic (token as password) from Authorization, else x-api-key."""
    h = headers.get("authorization")
    if h:
        m = re.match(r"^\s*(Bearer|Basic)\s+(\S+)\s*$", h, re.IGNORECASE)
        if m:
            if m.group(1).lower() == "bearer":
                return m.group(2)
            try:
                dec = base64.b64decode(m.group(2)).decode()
            except (binascii.Error, UnicodeDecodeError):
                return None
            return dec.split(":", 1)[1] if ":" in dec else dec
    return headers.get("x-api-key") or None


class Authenticator:
    def __init__(self, service_tokens: dict[str, str], token_keys: list[bytes]) -> None:
        self._service = {hashlib.sha256(t.encode()).digest(): name for t, name in service_tokens.items()}
        self.token_keys = token_keys

    def authenticate(self, headers: dict[str, str], now_s: int) -> Principal:
        cred = credential_from(headers)
        if not cred:
            raise AuthError(401, "authentication_error", "authentication required")
        tenant_h, task_h = headers.get("x-msn-tenant-id"), headers.get("x-msn-task-id")
        if cred.startswith(SESSION_TOKEN_PREFIX + "."):
            c = verify_session_token(self.token_keys, cred, now_s)
            # A sandbox cannot re-scope itself: headers, when present, must match the token.
            if (tenant_h and tenant_h != c["tid"]) or (task_h and task_h != c["task"]):
                raise AuthError(403, "permission_error", "tenant/task headers do not match the session token")
            return Principal(kind="session", identity=f"session:{c['sid']}", tenant_id=c["tid"], task_id=c["task"],
                             session_id=c["sid"], models=tuple(c["models"]) if c.get("models") is not None else None,
                             expires_at=c["exp"])
        digest = hashlib.sha256(cred.encode()).digest()
        name = next((n for d, n in self._service.items() if hmac.compare_digest(d, digest)), None)
        if name is None:
            raise AuthError(401, "authentication_error", "invalid credentials")
        for hname, v in (("x-msn-tenant-id", tenant_h), ("x-msn-task-id", task_h)):
            if v is not None and v != "" and not ID_RE.match(v):
                raise AuthError(400, "invalid_request_error", f"invalid {hname}")
        return Principal(kind="service", identity=name, tenant_id=tenant_h or None, task_id=task_h or None)
