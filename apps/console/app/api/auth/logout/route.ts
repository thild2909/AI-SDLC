/** Sign out: revoke the server-side session on the platform, then drop the cookie. */
import { NextResponse, type NextRequest } from 'next/server';
import { platformLogout, consoleOrigin } from '@/lib/admin-flows';
import { isSameOrigin, SESSION_COOKIE } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (token) await platformLogout(token).catch(() => undefined); // best effort: the cookie is dropped regardless
  const res = NextResponse.redirect(new URL('/login', consoleOrigin(req.url)), 303);
  res.cookies.delete(SESSION_COOKIE);
  // Workspace chats (tool results, pending proposals) live in localStorage: wipe them with the session.
  res.headers.set('Clear-Site-Data', '"storage"');
  return res;
}
