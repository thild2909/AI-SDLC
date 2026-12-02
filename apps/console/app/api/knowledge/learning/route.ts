/**
 * POST /api/knowledge/learning — learning record actions, proxied to the AI service with the caller's token:
 *   { op: 'promote-scope', memoryId, scope, reason }   lead | admin (enforced by the AI service)
 *   { op: 'to-loop-c', memoryId, reason }              lead | admin
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { aiErrorResponse, guardMutation } from '@/lib/server/ai-route';
import { LEARNING_SCOPES, learningApi } from '@/lib/server/knowledge';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MemoryId = z.string().trim().min(1).max(200);
const Reason = z.string().trim().min(3).max(1000);
const Body = z.discriminatedUnion('op', [
  z.object({ op: z.literal('promote-scope'), memoryId: MemoryId, scope: z.enum(LEARNING_SCOPES), reason: Reason }).strict(),
  z.object({ op: z.literal('to-loop-c'), memoryId: MemoryId, reason: Reason }).strict(),
]);

export async function POST(req: NextRequest) {
  const denied = await guardMutation(req);
  if (denied) return denied;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') }, { status: 400 });
  const b = parsed.data;
  try {
    return NextResponse.json(b.op === 'promote-scope' ? await learningApi.promoteScope(b.memoryId, b.scope, b.reason) : await learningApi.toLoopC(b.memoryId, b.reason));
  } catch (e) {
    return aiErrorResponse(e);
  }
}
