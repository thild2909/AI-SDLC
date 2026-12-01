/** GET /api/plugins/skill?id=<skillId> — one skill with all versions and bodies (AI service, caller's token). */
import { NextResponse, type NextRequest } from 'next/server';
import { SKILL_ID_RE } from '@/lib/plugins';
import { skillsApi } from '@/lib/server/ai';
import { aiErrorResponse } from '@/lib/server/ai-route';
import { getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  if (!(await getVerifiedSession())) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const id = req.nextUrl.searchParams.get('id') ?? '';
  if (!SKILL_ID_RE.test(id)) return NextResponse.json({ error: 'invalid skill id' }, { status: 400 });
  try {
    return NextResponse.json(await skillsApi.get(id));
  } catch (e) {
    return aiErrorResponse(e);
  }
}
