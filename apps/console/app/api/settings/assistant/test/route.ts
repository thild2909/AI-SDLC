/**
 * POST /api/settings/assistant/test — admin-only, same-origin. Body: the (possibly unsaved) assistant settings.
 * Makes one tiny Messages call to the selected backend with the console server's credential and reports the result.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { isAdmin, isSameOrigin } from '@/lib/auth';
import { testAssistantBackend } from '@/lib/server/provider-test';
import { getVerifiedSession } from '@/lib/server/session';
import { AssistantSettingsSchema } from '@/lib/settings-assistant';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  }
  const session = await getVerifiedSession();
  if (!session) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  if (!isAdmin(session)) return NextResponse.json({ error: 'admin role required' }, { status: 403 });
  const parsed = AssistantSettingsSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid settings', issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }, { status: 422 });
  return NextResponse.json(await testAssistantBackend(parsed.data, process.env, session.tenant), { headers: { 'cache-control': 'no-store' } });
}
