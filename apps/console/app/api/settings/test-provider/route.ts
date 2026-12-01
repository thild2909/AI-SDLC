/**
 * POST /api/settings/test-provider — admin-only, same-origin. Tests a typed provider key once (list models) and returns
 * ok/latency/detail. The key is not stored, logged or echoed.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { isAdmin, isSameOrigin } from '@/lib/auth';
import { testProvider } from '@/lib/server/provider-test';
import { getVerifiedSession } from '@/lib/server/session';
import { PROVIDER_KINDS } from '@/lib/settings-providers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Body = z.object({ kind: z.enum(PROVIDER_KINDS), apiKey: z.string().max(4096).default(''), apiBase: z.string().max(2048).optional() }).strict();

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  }
  const session = await getVerifiedSession();
  if (!session) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  if (!isAdmin(session)) return NextResponse.json({ error: 'admin role required' }, { status: 403 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid request' }, { status: 400 });
  const result = await testProvider(parsed.data.kind, parsed.data.apiKey, parsed.data.apiBase);
  return NextResponse.json(result, { headers: { 'cache-control': 'no-store' } });
}
