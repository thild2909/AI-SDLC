/**
 * Plugin marketplaces (AI service /v1/marketplaces*, caller's token; RBAC enforced there):
 *   GET  /api/plugins/marketplaces                     { marketplaces, items } (items of every marketplace, ranked)
 *   POST /api/plugins/marketplaces
 *     { op: 'add', url, ref? }                             lead | admin — scan + score a GitHub repository
 *     { op: 'sync' | 'remove', marketplaceId }             sync: lead | admin, remove: admin
 *     { op: 'importSkill', marketplaceId, itemId, skillId? } lead | admin — DRAFT skill version
 *     { op: 'markImported', marketplaceId, itemId, integrationId }  admin — after the console created the integration
 *     { op: 'uninstall', marketplaceId, itemId }           skill (lead | admin): its tenant versions are deprecated;
 *                                                          connector (admin): the platform integration is deleted first
 *     { op: 'forgetConnector', integrationId }             admin — an integration deleted elsewhere is re-importable
 *
 * GET reconciles connectors with the platform: an item "imported as" an integration that no longer exists is shown
 * (and recorded, for admins) as not installed, so it can be imported again.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { marketplaceApi, type MarketplaceItemView } from '@/lib/server/ai';
import { api } from '@/lib/server/trpc';
import { describeError } from '@/lib/errors';
import { aiErrorResponse, guardMutation } from '@/lib/server/ai-route';
import { getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  if (!(await getVerifiedSession())) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  try {
    const [m, i, dir] = await Promise.all([marketplaceApi.list(), marketplaceApi.items(), api().then((c) => c.admin.integrations.directory.query()).catch(() => null)]);
    let items: MarketplaceItemView[] = i.items;
    if (dir) {
      const live = new Set(dir.items.map((x) => x.integrationId));
      const stale = items.filter((x) => x.kind === 'connector' && x.importedAs && !live.has(x.importedAs));
      if (stale.length) {
        const gone = new Set(stale.map((x) => x.importedAs));
        items = items.map((x) => (x.kind === 'connector' && x.importedAs && gone.has(x.importedAs)
          ? { ...x, importedAs: null, importedSha: null, importedBy: null, importedAt: null, updateAvailable: false } : x));
        // admins also clear the record (best effort: the view above is already right)
        if (dir.canManage) await Promise.allSettled([...gone].map((id) => marketplaceApi.forgetConnector(id!)));
      }
    }
    const counts = new Map<string, number>();
    for (const x of items) if (x.importedAs) counts.set(x.marketplaceId, (counts.get(x.marketplaceId) ?? 0) + 1);
    return NextResponse.json({ marketplaces: m.items.map((mp) => ({ ...mp, imported: counts.get(mp.marketplaceId) ?? 0 })), items });
  } catch (e) {
    return aiErrorResponse(e);
  }
}

const Id = z.string().min(1).max(64);
const Body = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), url: z.string().url().max(300), ref: z.string().max(200).optional() }).strict(),
  z.object({ op: z.enum(['sync', 'remove']), marketplaceId: Id }).strict(),
  z.object({ op: z.literal('importSkill'), marketplaceId: Id, itemId: z.string().min(1).max(300), skillId: z.string().max(130).optional() }).strict(),
  z.object({ op: z.literal('markImported'), marketplaceId: Id, itemId: z.string().min(1).max(300), integrationId: z.string().regex(/^int_[0-9a-z]{26}$/) }).strict(),
  z.object({ op: z.literal('uninstall'), marketplaceId: Id, itemId: z.string().min(1).max(300) }).strict(),
  z.object({ op: z.literal('forgetConnector'), integrationId: z.string().regex(/^int_[0-9a-z]{26}$/) }).strict(),
]);

export async function POST(req: NextRequest) {
  const denied = await guardMutation(req);
  if (denied) return denied;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') }, { status: 400 });
  const b = parsed.data;
  try {
    switch (b.op) {
      case 'add': return NextResponse.json(await marketplaceApi.add(b.url, b.ref), { status: 201 });
      case 'sync': return NextResponse.json(await marketplaceApi.sync(b.marketplaceId));
      case 'remove': return NextResponse.json(await marketplaceApi.remove(b.marketplaceId));
      case 'importSkill': return NextResponse.json(await marketplaceApi.importSkill(b.marketplaceId, b.itemId, b.skillId), { status: 201 });
      case 'markImported': return NextResponse.json(await marketplaceApi.markImported(b.marketplaceId, b.itemId, b.integrationId));
      case 'forgetConnector': return NextResponse.json(await marketplaceApi.forgetConnector(b.integrationId));
      case 'uninstall': {
        const item = (await marketplaceApi.items({ marketplaceId: b.marketplaceId })).items.find((x) => x.itemId === b.itemId);
        if (!item) return NextResponse.json({ error: `item ${b.itemId} not found` }, { status: 404 });
        if (item.kind === 'connector' && item.importedAs) {
          // delete the platform integration (admin; RBAC enforced there); already gone = fine
          try { await (await api()).admin.integrations.delete.mutate({ id: item.importedAs }); } catch (e) {
            const v = describeError(e);
            if (v.code !== 'NOT_FOUND') return NextResponse.json({ error: `could not delete the connector: ${v.message}` }, { status: v.code === 'FORBIDDEN' ? 403 : 502 });
          }
        }
        return NextResponse.json(await marketplaceApi.uninstall(b.marketplaceId, b.itemId));
      }
    }
  } catch (e) {
    return aiErrorResponse(e);
  }
}
