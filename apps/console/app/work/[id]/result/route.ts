/**
 * GET /work/{id}/result[?changeSet=<id>] — downloads a work item's result as a git patch (`git apply` / `git am`-free
 * unified diff): the given change set, else the work-item result change set (sourceRef `wi:<id>`). The change set must
 * belong to the work item; the platform authorises the read with the caller's own token.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { settle } from '@/lib/errors';
import { api } from '@/lib/server/trpc';
import { isWorkItemResult } from '../result-shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const client = await api();
  let changeSetId = req.nextUrl.searchParams.get('changeSet') ?? '';
  if (!changeSetId) {
    const list = await settle(client.reviews.list.query({ workItemId: id, limit: 100 }));
    if (!list.ok) return NextResponse.json({ error: list.error.message }, { status: list.error.code === 'UNAUTHORIZED' ? 401 : 502 });
    changeSetId = list.data.items.find((c) => isWorkItemResult(c, id))?.changeSetId ?? '';
    if (!changeSetId) return NextResponse.json({ error: 'this work item has no published result yet' }, { status: 404 });
  }
  const cs = await settle(client.reviews.get.query({ id: changeSetId }));
  if (!cs.ok) return NextResponse.json({ error: cs.error.message }, { status: cs.error.code === 'NOT_FOUND' ? 404 : cs.error.code === 'UNAUTHORIZED' ? 401 : 502 });
  if (cs.data.changeSet.workItemId !== id) return NextResponse.json({ error: 'change set does not belong to this work item' }, { status: 404 });
  const diff = await settle(client.reviews.diff.query({ id: changeSetId }));
  if (!diff.ok) return NextResponse.json({ error: diff.error.message }, { status: 502 });
  return new NextResponse(diff.data.unifiedDiff, {
    headers: {
      'content-type': 'text/x-diff; charset=utf-8',
      'content-disposition': `attachment; filename="${safe(id)}-${safe(changeSetId)}.patch"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}
