import { randomUUID } from 'node:crypto';
import { getDb } from '../db/client.ts';
import { parseCookies, serializeCookie } from '../cookies.ts';

export const SESSION_COOKIE = 'sid';

export interface User {
  id: string;
  email: string;
  name: string;
}

/** Create a session for an existing user; returns the session id (the `sid` cookie value). */
export function createSession(userId: string): string {
  const sid = randomUUID();
  getDb().prepare('INSERT INTO sessions (id, user_id, created_at) VALUES (?, ?, ?)').run(sid, userId, new Date().toISOString());
  return sid;
}

/** The signed-in user of this request (cookie `sid`), or null. */
export function getSessionUser(request: Request): User | null {
  const sid = parseCookies(request)[SESSION_COOKIE];
  if (!sid) return null;
  const row = getDb().prepare(
    'SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?',
  ).get(sid) as unknown as User | undefined;
  return row ?? null;
}

export function sessionCookie(sid: string): string {
  return serializeCookie(SESSION_COOKIE, sid);
}
