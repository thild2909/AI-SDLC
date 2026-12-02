import { getDb } from '../../../lib/db/client.ts';
import { createSession, sessionCookie } from '../../../lib/auth/session.ts';

/** Dev sign-in: POST {email} of a seeded user → sets the `sid` cookie. */
export async function POST(request: Request): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { email?: unknown } | null;
  const user = getDb().prepare('SELECT id FROM users WHERE email = ?').get(String(body?.email ?? '')) as { id: string } | undefined;
  if (!user) return Response.json({ error: 'unknown_user' }, { status: 401 });
  const sid = createSession(user.id);
  return Response.json({ ok: true }, { status: 201, headers: { 'set-cookie': sessionCookie(sid) } });
}
