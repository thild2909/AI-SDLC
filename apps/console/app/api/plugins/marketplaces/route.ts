/**
 * Plugin marketplaces (AI service /v1/marketplaces*, caller's token; RBAC enforced there):
 *   GET  /api/plugins/marketplaces                     { marketplaces, items } (items of every marketplace, ranked)
 *   POST /api/plugins/marketplaces
 *     { op: 'add', url, ref? }                             lead | admin — scan + score a GitHub repository
 *     { op: 'sync' | 'remove', marketplaceId }             sync: lead | admin, remove: admin
 *     { op: 'importSkill', marketplaceId, itemId, skillId? } lead | admin — DRAFT skill version
 *     { op: 'markImported', marketplaceId, itemId, integrationId }  admin — after the console created the integration
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { marketplaceApi } from '@/lib/server/ai';
import { aiErrorResponse, guardMutation } from '@/lib/server/ai-route';
import { getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  if (!(await getVerifiedSession())) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  try {
    const [m, i] = await Promise.all([marketplaceApi.list(), marketplaceApi.items()]);
    return NextResponse.json({ marketplaces: m.items, items: i.items });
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
    }
  } catch (e) {
    return aiErrorResponse(e);
  }
}
