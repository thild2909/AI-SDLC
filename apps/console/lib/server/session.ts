/** Server-side session lookup (server components, route handlers). */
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
  return { mode: 'oidc', token, subject: me.displayName || me.subject, tenant: me.tenantId, roles: me.roles };
});

export async function getSession(): Promise<SessionInfo | null> {
  const jar = await cookies();
  const raw = jar.get(SESSION_COOKIE)?.value;
  const s = sessionFrom(process.env, raw);
  if (!s || s.mode !== 'oidc' || !s.token) return s;
  if (s.token.split('.').length === 3 && !isOpaqueCredential(s.token)) return s; // JWT: decoded locally (UI hints only)
  return resolveOpaque(s.token);
}

/** Authorization header value for upstream calls (null when unauthenticated). */
export async function bearer(): Promise<string | null> {
  const jar = await cookies();
  const s = sessionFrom(process.env, jar.get(SESSION_COOKIE)?.value);
  return s?.token ? `Bearer ${s.token}` : null;
}
