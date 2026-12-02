/**
 * Incident actions for client components: POST `{action, ...}` → platform `POST /v1/incidents/{id}:{action}` with the
 * session's bearer token added server-side. Same-origin only (CSRF); the platform enforces RBAC.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { isSameOrigin } from '@/lib/auth';
import { describeError } from '@/lib/errors';
import { platformRest } from '@/lib/server/monitoring';

export const dynamic = 'force-dynamic';

const ACTIONS = new Set(['acknowledge', 'mitigate', 'resolve', 'createBug', 'analyze', 'rollback']);

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: { message: 'cross-origin request refused', data: { code: 'FORBIDDEN', httpStatus: 403 } } }, { status: 403 });
  }
  const { id } = await ctx.params;
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(id)) return NextResponse.json({ error: { message: 'bad incident id', data: { code: 'BAD_REQUEST', httpStatus: 400 } } }, { status: 400 });
  let body: Record<string, unknown>;
  try { body = (await req.json()) as Record<string, unknown>; } catch { return NextResponse.json({ error: { message: 'invalid JSON body', data: { code: 'BAD_REQUEST', httpStatus: 400 } } }, { status: 400 }); }
  const { action, ...rest } = body;
  if (typeof action !== 'string' || !ACTIONS.has(action)) return NextResponse.json({ error: { message: 'unknown action', data: { code: 'BAD_REQUEST', httpStatus: 400 } } }, { status: 400 });
  try {
    const data = await platformRest<unknown>(`/v1/incidents/${encodeURIComponent(id)}:${action}`, { method: 'POST', body: rest });
    return NextResponse.json({ data }, { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    const v = describeError(e);
    return NextResponse.json({ error: { message: v.message, data: { code: v.code, httpStatus: v.status ?? 500, msnCode: v.msnCode } } }, { status: v.status ?? 500 });
  }
}
