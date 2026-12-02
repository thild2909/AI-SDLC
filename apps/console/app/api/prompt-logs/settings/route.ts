/**
 * PUT /api/prompt-logs/settings — turn the model gateway prompt/completion log on or off for the caller's tenant.
 * Admin only (`models.promptlogs.read`), checked here against the platform-verified session (the gateway admin API
 * only sees the console's service token). The gateway refuses enabling it for zero-data-retention tenants (409/422).
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { isSameOrigin } from '@/lib/auth';
import { GatewayError, promptLogApi } from '@/lib/server/prompt-logs';
import { getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Body = z.object({
  enabled: z.boolean(),
  sampleRate: z.number().min(0).max(1),
  maxChars: z.number().int().min(256).max(1_000_000),
  retentionDays: z.number().int().min(1).max(365),
}).strict();

export async function PUT(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  }
  const session = await getVerifiedSession();
  if (!session) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') }, { status: 400 });
  try {
    return NextResponse.json(await promptLogApi.putSettings(session, parsed.data));
  } catch (e) {
    if (e instanceof GatewayError) return NextResponse.json({ error: e.message }, { status: e.status });
    return NextResponse.json({ error: 'model gateway request failed' }, { status: 502 });
  }
}
