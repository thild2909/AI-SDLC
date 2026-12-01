/**
 * POST /api/chat — streams one assistant turn as NDJSON (`ChatEvent` per line). Same-origin only (CSRF) and
 * requires a session (middleware). The Anthropic key and the platform token stay on the server.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { isSameOrigin } from '@/lib/auth';
import { PLUGIN_IDS, attachmentKind, attachmentsError, normalizeOptions, type ChatEvent } from '@/lib/chat';
import { runAssistant } from '@/lib/server/assistant';
import { ownerKey } from '@/lib/server/assistant-memory-store';
import { chatHourLimiter, chatMinuteLimiter } from '@/lib/server/rate-limit';
import { getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

const Attachment = z.object({
  name: z.string().min(1).max(255),
  mediaType: z.string().max(120),
  size: z.number().int().min(0),
  kind: z.enum(['image', 'pdf', 'text', 'document']),
  data: z.string().max(10_000_000).regex(/^[A-Za-z0-9+/]*={0,2}$/, 'base64').optional(),
  text: z.string().max(300_000).optional(),
});

const Body = z.object({
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']), text: z.string().max(40_000), attachments: z.array(Attachment).max(50).optional(),
  })).min(1).max(200),
  mode: z.enum(['supervised', 'autonomous']).default('supervised'),
  context: z.object({ projectId: z.string().max(200).optional(), workItemId: z.string().max(200).optional() }).optional(),
  options: z.object({ webSearch: z.boolean().optional(), memory: z.boolean().optional(), plugins: z.array(z.enum(PLUGIN_IDS as [string, ...string[]])).max(20).optional(), skills: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]{1,62}(?:\/[a-z0-9][a-z0-9._-]{0,62})?$/)).max(6).optional() }).optional(),
});

type Turn = z.infer<typeof Body>['messages'][number];

/**
 * Re-check attachments server side: sizes are measured from the content (not the client's claim), kinds re-derived,
 * and only the latest user turn may carry content.
 */
function checkAttachments(messages: Turn[]): string | null {
  const last = messages.length - 1;
  for (const [i, m] of messages.entries()) {
    for (const a of m.attachments ?? []) {
      if (m.role !== 'user') return 'attachments are only allowed on user messages';
      if (attachmentKind(a.name, a.mediaType) !== a.kind) return `${a.name}: type does not match its content kind`;
      if (i !== last && (a.data || a.text)) return 'only the latest message may carry file content';
      if (i === last && !(a.kind === 'text' ? a.text !== undefined : a.data)) return `${a.name}: missing content`;
    }
  }
  const files = (messages[last]?.attachments ?? []).map((a) => ({
    name: a.name, mediaType: a.mediaType, size: a.data ? Math.floor((a.data.length * 3) / 4) : Buffer.byteLength(a.text ?? '', 'utf8'),
  }));
  return attachmentsError(files);
}

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  }
  const session = await getVerifiedSession();
  if (!session) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  // Each message runs an agent loop against a paid model: bound it per user.
  const who = ownerKey(session);
  if (!chatMinuteLimiter.hit(who) || !chatHourLimiter.hit(who)) {
    return NextResponse.json({ error: 'Too many messages. Wait a moment and try again.' }, { status: 429, headers: { 'retry-after': '60' } });
  }
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid request', issues: parsed.error.issues.slice(0, 5) }, { status: 400 });
  const attErr = checkAttachments(parsed.data.messages);
  if (attErr) return NextResponse.json({ error: attErr }, { status: 400 });
  const request = { ...parsed.data, options: normalizeOptions(parsed.data.options as Parameters<typeof normalizeOptions>[0]) };

  const encoder = new TextEncoder();
  const abort = new AbortController();
  req.signal.addEventListener('abort', () => abort.abort());
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (e: ChatEvent) => { try { controller.enqueue(encoder.encode(`${JSON.stringify(e)}\n`)); } catch { /* client gone */ } };
      await runAssistant(request, emit, abort.signal, ownerKey(session), session.tenant);
      try { controller.close(); } catch { /* already closed */ }
    },
    cancel() { abort.abort(); },
  });
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-msn-build': process.env.MSN_BUILD_STAMP ?? '' } });
}
