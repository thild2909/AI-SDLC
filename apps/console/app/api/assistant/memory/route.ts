/**
 * The caller's own Workspace-assistant personal memory.
 * GET  /api/assistant/memory          → { notes }
 * DELETE /api/assistant/memory?id=…   → same-origin; removes one note (id=all clears every note)
 */
import { NextResponse, type NextRequest } from 'next/server';
import { isSameOrigin } from '@/lib/auth';
import { forgetNote, listNotes, ownerKey } from '@/lib/server/assistant-memory-store';
import { getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  const s = await getVerifiedSession();
  if (!s) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  return NextResponse.json({ notes: await listNotes(ownerKey(s)) }, { headers: { 'cache-control': 'no-store' } });
}

export async function DELETE(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  }
  const s = await getVerifiedSession();
  if (!s) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const id = req.nextUrl.searchParams.get('id') ?? '';
  if (!/^(all|m[0-9a-f]{8})$/.test(id)) return NextResponse.json({ error: 'invalid id' }, { status: 400 });
  const owner = ownerKey(s);
  const ids = id === 'all' ? (await listNotes(owner)).map((n) => n.id) : [id];
  for (const x of ids) await forgetNote(owner, x);
  return NextResponse.json({ notes: await listNotes(owner) });
}
