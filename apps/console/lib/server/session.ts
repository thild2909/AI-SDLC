/** Server-side session lookup (server components, route handlers). */
import { cookies } from 'next/headers';
import { SESSION_COOKIE, sessionFrom, type SessionInfo } from '../auth';

export async function getSession(): Promise<SessionInfo | null> {
  const jar = await cookies();
  return sessionFrom(process.env, jar.get(SESSION_COOKIE)?.value);
}

/** Authorization header value for upstream calls (null when unauthenticated). */
export async function bearer(): Promise<string | null> {
  const s = await getSession();
  return s?.token ? `Bearer ${s.token}` : null;
}
