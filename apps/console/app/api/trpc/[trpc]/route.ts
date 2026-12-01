/**
 * tRPC proxy for client components: `/api/trpc/<paths>` → `<MSN_PLATFORM_URL>/trpc/<paths>`, adding the session's
 * bearer token server-side. Mutations must be same-origin (CSRF). Bodies/queries are forwarded byte-for-byte
 * (superjson stays end-to-end), and only a safe subset of response headers is passed back.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { isSameOrigin } from '@/lib/auth';
import { readEnv } from '@/lib/env';
import { bearer } from '@/lib/server/session';

export const dynamic = 'force-dynamic';

async function proxy(req: NextRequest, ctx: { params: Promise<{ trpc: string }> }) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: { message: 'cross-origin request refused', code: 'FORBIDDEN' } }, { status: 403 });
  }
  const { trpc } = await ctx.params;
  if (!/^[A-Za-z0-9_.,]+$/.test(trpc)) return NextResponse.json({ error: { message: 'bad procedure path', code: 'BAD_REQUEST' } }, { status: 400 });
  const env = readEnv();
  const auth = await bearer();
  const target = `${env.MSN_PLATFORM_URL}/trpc/${trpc}${req.nextUrl.search}`;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (auth) headers.authorization = auth;
  const ct = req.headers.get('content-type'); if (ct) headers['content-type'] = ct;
  const batch = req.headers.get('trpc-accept'); if (batch) headers['trpc-accept'] = batch;
  try {
    const upstream = await fetch(target, {
      method: req.method, headers, cache: 'no-store', signal: AbortSignal.timeout(env.MSN_UPSTREAM_TIMEOUT_MS),
      ...(req.method === 'POST' ? { body: await req.text() } : {}),
    });
    const out = new Headers({ 'content-type': upstream.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' });
    return new NextResponse(upstream.body, { status: upstream.status, headers: out });
  } catch (e) {
    const message = e instanceof Error && e.name === 'TimeoutError' ? 'platform timed out' : 'platform unreachable';
    // tRPC-shaped (superjson-encoded) error so the client surfaces a meaningful code; batches get one entry per call
    const one = { error: { json: { message, code: -32603, data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 } } } };
    const body = req.nextUrl.searchParams.get('batch') === '1' ? trpc.split(',').map(() => one) : one;
    return NextResponse.json(body, { status: 503 });
  }
}

export { proxy as GET, proxy as POST };
