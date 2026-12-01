/**
 * GET /api/settings/assistant — any signed-in user (the Workspace needs the mode rules).
 * PUT /api/settings/assistant — admin-only, same-origin; body { assistant, expectedVersion } (409 on a stale version).
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { isAdmin, isSameOrigin } from '@/lib/auth';
import { SettingsConflict, readSettings, writeAssistantSettings } from '@/lib/server/console-settings';
import { getVerifiedSession } from '@/lib/server/session';
import { AssistantSettingsSchema } from '@/lib/settings-assistant';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  if (!(await getVerifiedSession())) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  return NextResponse.json(await readSettings(), { headers: { 'cache-control': 'no-store' } });
}

const Body = z.object({ assistant: z.unknown(), expectedVersion: z.number().int().min(0) }).strict();

export async function PUT(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  }
  const session = await getVerifiedSession();
  if (!session) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  if (!isAdmin(session)) return NextResponse.json({ error: 'admin role required' }, { status: 403 });
  const body = Body.safeParse(await req.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'invalid request' }, { status: 400 });
  const settings = AssistantSettingsSchema.safeParse(body.data.assistant);
  if (!settings.success) return NextResponse.json({ error: 'invalid settings', issues: settings.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }, { status: 422 });
  try {
    return NextResponse.json(await writeAssistantSettings(settings.data, body.data.expectedVersion, session.subject));
  } catch (e) {
    if (e instanceof SettingsConflict) return NextResponse.json({ error: e.message, currentVersion: e.current }, { status: 409 });
    throw e;
  }
}
