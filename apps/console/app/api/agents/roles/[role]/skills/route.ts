/**
 * PUT  /api/agents/roles/{role}/skills { skills, expectedVersion } — replace the role's skill set (lead | admin)
 * POST /api/agents/roles/{role}/skills { op: 'reset' }            — back to the role default (lead | admin)
 * Proxied to the AI service with the caller's token (409 when the role was changed since `expectedVersion`).
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { isAgentRole, skillsApi } from '@/lib/server/ai';
import { aiErrorResponse, guardMutation } from '@/lib/server/ai-route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { params: Promise<{ role: string }> };
const PutBody = z.object({ skills: z.array(z.string().min(1).max(130)).max(50), expectedVersion: z.number().int().min(0) }).strict();
const PostBody = z.object({ op: z.literal('reset') }).strict();

async function roleOf(ctx: Ctx) {
  const { role } = await ctx.params;
  return isAgentRole(role) ? role : null;
}

export async function PUT(req: NextRequest, ctx: Ctx) {
  const denied = await guardMutation(req);
  if (denied) return denied;
  const role = await roleOf(ctx);
  if (!role) return NextResponse.json({ error: 'unknown agent role' }, { status: 404 });
  const b = PutBody.safeParse(await req.json().catch(() => null));
  if (!b.success) return NextResponse.json({ error: 'invalid request' }, { status: 400 });
  try {
    return NextResponse.json(await skillsApi.setRoleSkills(role, b.data.skills, b.data.expectedVersion));
  } catch (e) {
    return aiErrorResponse(e);
  }
}

export async function POST(req: NextRequest, ctx: Ctx) {
  const denied = await guardMutation(req);
  if (denied) return denied;
  const role = await roleOf(ctx);
  if (!role) return NextResponse.json({ error: 'unknown agent role' }, { status: 404 });
  if (!PostBody.safeParse(await req.json().catch(() => null)).success) return NextResponse.json({ error: 'invalid request' }, { status: 400 });
  try {
    return NextResponse.json(await skillsApi.resetRoleSkills(role));
  } catch (e) {
    return aiErrorResponse(e);
  }
}
