/**
 * POST /api/learning/loop-c — Loop C candidate actions, proxied to the AI service with the caller's own token:
 *   { op: 'approve', candidateId, approved, note }   owner / admin (the AI service enforces it; not the proposer)
 *   { op: 'adopt', candidateId }                     shadow → held-out pass → owner approval → adopt (LoopC refuses otherwise: 409)
 *   { op: 'rollback', target }                       one-step rollback of the target's active version
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { aiErrorResponse, guardMutation } from '@/lib/server/ai-route';
import { loopCApi } from '@/lib/server/knowledge';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Id = z.string().trim().min(1).max(200);
const Body = z.discriminatedUnion('op', [
  z.object({ op: z.literal('approve'), candidateId: Id, approved: z.boolean(), note: z.string().trim().max(2000).default('') }).strict(),
  z.object({ op: z.literal('adopt'), candidateId: Id }).strict(),
  z.object({ op: z.literal('rollback'), target: z.string().trim().min(1).max(300) }).strict(),
]);

export async function POST(req: NextRequest) {
  const denied = await guardMutation(req);
  if (denied) return denied;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') }, { status: 400 });
  const b = parsed.data;
  try {
    if (b.op === 'approve') return NextResponse.json(await loopCApi.approve(b.candidateId, b.approved, b.note));
    if (b.op === 'adopt') return NextResponse.json(await loopCApi.adopt(b.candidateId));
    return NextResponse.json(await loopCApi.rollback(b.target));
  } catch (e) {
    return aiErrorResponse(e);
  }
}
