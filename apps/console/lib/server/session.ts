/** Server-side session lookup (server components, route handlers). */
import { AsyncLocalStorage } from 'node:async_hooks';
import { cookies } from 'next/headers';
import { cache } from 'react';
import { isOpaqueCredential, SESSION_COOKIE, sessionFrom, type SessionInfo } from '../auth';
import { platformWhoAmI } from '../admin-flows';

/**
 * Opaque platform credentials (SSO session `msnses.…`, dev tokens pasted on the login page) carry no claims, so the
 * subject / tenant / roles are resolved by the platform (`GET /v1/auth/me`) — once per request (React cache).
 * A revoked or expired session resolves to null.
 */
const resolveOpaque = cache(async (token: string): Promise<SessionInfo | null> => {
  const me = await platformWhoAmI(token);
  if (!me) return null;
  return {
    mode: 'oidc', token, subject: me.displayName || me.subject, principalId: me.subject, tenant: me.tenantId, roles: me.roles,
    projectRoles: me.projectRoles ?? {},
  };
});

export async function getSession(): Promise<SessionInfo | null> {
  const jar = await cookies();
  const raw = jar.get(SESSION_COOKIE)?.value;
  const s = sessionFrom(process.env, raw);
  if (!s || s.mode !== 'oidc' || !s.token) return s;
  if (s.token.split('.').length === 3 && !isOpaqueCredential(s.token)) return s; // JWT: decoded locally (UI hints only)
  return resolveOpaque(s.token);
}

/**
 * Session verified by the platform, for route handlers that act on the console server itself (chat, settings, provider
 * tests) — the platform never sees those calls, so a locally decoded JWT is not enough. Every credential (JWT or opaque)
 * is resolved via `GET /v1/auth/me`; an unverifiable or unreachable platform yields null (fail closed).
 */
export async function getVerifiedSession(): Promise<SessionInfo | null> {
  const jar = await cookies();
  const s = sessionFrom(process.env, jar.get(SESSION_COOKIE)?.value);
  if (!s || s.mode !== 'oidc' || !s.token) return s;
  return resolveOpaque(s.token).catch(() => null);
}

/** True when a session cookie is present but the platform no longer accepts it (expired / revoked / forged). */
export async function hasStaleSession(): Promise<boolean> {
  const jar = await cookies();
  const raw = jar.get(SESSION_COOKIE)?.value;
  const s = sessionFrom(process.env, raw);
  if (!raw || !s || s.mode !== 'oidc' || !s.token) return false;
  try { return (await resolveOpaque(s.token)) === null; } catch { return false; /* platform unreachable: not proof of staleness */ }
}

/**
 * Work that outlives its HTTP request (a workspace chat run keeps going after the browser left) runs with the caller's
 * credential captured at the start, instead of reading the cookie of a request that has already ended.
 */
const detachedAuth = new AsyncLocalStorage<{ bearer: string | null }>();
export function withBearer<T>(auth: string | null, fn: () => Promise<T>): Promise<T> {
  return detachedAuth.run({ bearer: auth }, fn);
}

/** Authorization header value for upstream calls (null when unauthenticated). */
export async function bearer(): Promise<string | null> {
  const detached = detachedAuth.getStore();
  if (detached) return detached.bearer;
  const jar = await cookies();
  const s = sessionFrom(process.env, jar.get(SESSION_COOKIE)?.value);
  return s?.token ? `Bearer ${s.token}` : null;
}
