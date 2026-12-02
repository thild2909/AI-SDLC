/**
 * DELETE /api/chat/runs — stop every answer of the signed-in user still running on the server (the way out when the
 * concurrent-answer limit is reached by runs this browser cannot see: another browser, a deleted conversation).
 */
import { NextResponse, type NextRequest } from 'next/server';
import { isSameOrigin } from '@/lib/auth';
import { ownerKey } from '@/lib/server/assistant-memory-store';
import { stopAllRuns } from '@/lib/server/chat-runs';
import { getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function DELETE(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  }
  const session = await getVerifiedSession();
  if (!session) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  return NextResponse.json({ stopped: stopAllRuns(ownerKey(session)) });
}
