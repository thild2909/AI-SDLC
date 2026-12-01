/**
 * POST /api/chat — streams one assistant turn as NDJSON (`ChatEvent` per line). Same-origin only (CSRF) and
 * requires a session (middleware). The Anthropic key and the platform token stay on the server.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { isSameOrigin } from '@/lib/auth';
import type { ChatEvent } from '@/lib/chat';
import { runAssistant } from '@/lib/server/assistant';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

const Body = z.object({
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(40_000) })).min(1).max(200),
  mode: z.enum(['supervised', 'autonomous']).default('supervised'),
  context: z.object({ projectId: z.string().max(200).optional(), workItemId: z.string().max(200).optional() }).optional(),
});

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  }
  if (!(await getSession())) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid request', issues: parsed.error.issues.slice(0, 5) }, { status: 400 });

  const encoder = new TextEncoder();
  const abort = new AbortController();
  req.signal.addEventListener('abort', () => abort.abort());
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (e: ChatEvent) => { try { controller.enqueue(encoder.encode(`${JSON.stringify(e)}\n`)); } catch { /* client gone */ } };
      await runAssistant(parsed.data, emit, abort.signal);
      try { controller.close(); } catch { /* already closed */ }
    },
    cancel() { abort.abort(); },
  });
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
}
