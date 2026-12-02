/**
 * GET    /api/chat/runs/{id}?after=N — re-attach to a workspace chat run: every event after index N, then live until it
 *                                      finishes (404 when the run is unknown: console restarted, or expired).
 * DELETE /api/chat/runs/{id}          — Stop: cancel the run on the server. The only way a run is cancelled.
 * Only the user who started the run can see or stop it (another user's id behaves as unknown).
 */
import { NextResponse, type NextRequest } from 'next/server';
import { isSameOrigin } from '@/lib/auth';
import { RUN_ID_RE } from '@/lib/chat';
import { ownerKey } from '@/lib/server/assistant-memory-store';
import { NDJSON_HEADERS, getRun, stopRun, subscribe } from '@/lib/server/chat-runs';
import { getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, ctx: Ctx) {
  const session = await getVerifiedSession();
  if (!session) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const { id } = await ctx.params;
  if (!RUN_ID_RE.test(id)) return NextResponse.json({ error: 'invalid run id' }, { status: 400 });
  const run = getRun(id, ownerKey(session));
  if (!run) return NextResponse.json({ error: 'This answer is no longer running on the server (the console was restarted or it expired).' }, { status: 404 });
  const after = Number.parseInt(req.nextUrl.searchParams.get('after') ?? '0', 10);
  return new Response(subscribe(run, Number.isFinite(after) && after > 0 ? after : 0, req.signal), {
    headers: { ...NDJSON_HEADERS, 'x-msn-build': process.env.MSN_BUILD_STAMP ?? '' },
  });
}

export async function DELETE(req: NextRequest, ctx: Ctx) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  }
  const session = await getVerifiedSession();
  if (!session) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const { id } = await ctx.params;
  if (!RUN_ID_RE.test(id)) return NextResponse.json({ error: 'invalid run id' }, { status: 400 });
  return NextResponse.json({ result: stopRun(id, ownerKey(session)) });
}
