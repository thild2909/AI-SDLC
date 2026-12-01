/**
 * POST /api/agents/skills — skill version operations, proxied to the AI service with the caller's token:
 *   { op: 'create', skillId, version?, title, summary, body?, keywords?, paths?, changeNote? }   lead | admin
 *   { op: 'activate' | 'deprecate', skillId, version }                                          admin | approver
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { skillsApi } from '@/lib/server/ai';
import { aiErrorResponse, guardMutation } from '@/lib/server/ai-route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Trigger = z.string().trim().min(1).max(200);
const Body = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('create'), skillId: z.string().trim().min(2).max(130), version: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
    title: z.string().trim().min(1).max(120), summary: z.string().trim().min(1).max(1000), body: z.string().max(20000).optional(),
    keywords: z.array(Trigger).max(20).optional(), paths: z.array(Trigger).max(20).optional(), changeNote: z.string().max(500).optional(),
  }).strict(),
  z.object({ op: z.enum(['activate', 'deprecate']), skillId: z.string().min(1), version: z.string().regex(/^\d+\.\d+\.\d+$/) }).strict(),
]);

export async function POST(req: NextRequest) {
  const denied = await guardMutation(req);
  if (denied) return denied;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') }, { status: 400 });
  const b = parsed.data;
  try {
    if (b.op === 'create') {
      const { op: _op, ...input } = b;
      return NextResponse.json(await skillsApi.create(input), { status: 201 });
    }
    return NextResponse.json(b.op === 'activate' ? await skillsApi.activate(b.skillId, b.version) : await skillsApi.deprecate(b.skillId, b.version));
  } catch (e) {
    return aiErrorResponse(e);
  }
}
