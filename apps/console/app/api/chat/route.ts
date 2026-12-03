/**
 * POST /api/chat — starts one assistant turn as a server-side run (lib/server/chat-runs.ts) and streams it as NDJSON
 * (`WireEvent` per line). The run does NOT depend on this connection: closing the tab, switching page or a dropped
 * connection only detaches; the browser re-attaches with GET /api/chat/runs/{runId}?after=N and only
 * DELETE /api/chat/runs/{runId} (Stop) cancels it. Autonomous mode keeps driving an unfinished goal on the server
 * (up to MAX_AUTO_ROUNDS continuations), so it also goes on while no browser is watching.
 * Same-origin only (CSRF) and requires a session (middleware). The Anthropic key and the platform token stay on the server.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { isSameOrigin } from '@/lib/auth';
import { PLUGIN_IDS, RUN_ID_RE, attachmentKind, attachmentsError, normalizeOptions } from '@/lib/chat';
import { MAX_TURN_CHARS, MAX_TURNS, fitHistory } from '@/lib/chat-recovery';
import { ownerKey } from '@/lib/server/assistant-memory-store';
import { NDJSON_HEADERS, startRun, subscribe } from '@/lib/server/chat-runs';
import { runTurn } from '@/lib/server/chat-turn';
import { chatHourLimiter, chatMinuteLimiter } from '@/lib/server/rate-limit';
import { bearer, getVerifiedSession, withBearer } from '@/lib/server/session';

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
  runId: z.string().regex(RUN_ID_RE).optional(),
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']), text: z.string().max(MAX_TURN_CHARS), attachments: z.array(Attachment).max(50).optional(),
  })).min(1).max(MAX_TURNS),
  mode: z.enum(['supervised', 'autonomous']).default('supervised'),
  context: z.object({ projectId: z.string().max(200).optional(), workItemId: z.string().max(200).optional() }).optional(),
  options: z.object({ webSearch: z.boolean().optional(), memory: z.boolean().optional(), plugins: z.array(z.enum(PLUGIN_IDS as [string, ...string[]])).max(20).optional(), skills: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]{1,62}(?:\/[a-z0-9][a-z0-9._-]{0,62})?$/)).max(6).optional() }).optional(),
});

type Turn = z.infer<typeof Body>['messages'][number];

/**
 * A long conversation (an answer over the per-message limit, or more turns than allowed) is fitted, not refused:
 * every new question in it was rejected with "invalid request" (2026-12-03, a 54 596-character report). The browser
 * fits its history too (lib/chat-recovery toTurns); this also covers pages still running an older bundle.
 */
function fitRequest(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { messages?: unknown }).messages)) return raw;
  const msgs = (raw as { messages: unknown[] }).messages;
  if (!msgs.every((m) => !!m && typeof m === 'object' && typeof (m as { text?: unknown }).text === 'string' && typeof (m as { role?: unknown }).role === 'string')) return raw;
  return { ...raw, messages: fitHistory(msgs as { role: string; text: string }[], MAX_TURNS) };
}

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
  const parsed = Body.safeParse(fitRequest(await req.json().catch(() => null)));
  if (!parsed.success) return NextResponse.json({ error: 'invalid request', issues: parsed.error.issues.slice(0, 5) }, { status: 400 });
  const attErr = checkAttachments(parsed.data.messages);
  if (attErr) return NextResponse.json({ error: attErr }, { status: 400 });
  const request = { ...parsed.data, options: normalizeOptions(parsed.data.options as Parameters<typeof normalizeOptions>[0]) };

  const runId = parsed.data.runId ?? crypto.randomUUID();
  const owner = who;
  const tenant = session.tenant;
  // The run outlives this request: its platform calls use the credential captured now, not this request's cookies.
  const auth = await bearer();
  const started = startRun(runId, owner, (emit, signal) => withBearer(auth, () => runTurn(request, emit, signal, { owner, tenant })));
  if (!started.ok) return NextResponse.json({ error: started.error, ...(started.code ? { code: started.code } : {}) }, { status: started.status });
  // A closed connection ends only this subscription (req.signal), never the run.
  return new Response(subscribe(started.run, 0, req.signal), { headers: { ...NDJSON_HEADERS, 'x-msn-run-id': runId, 'x-msn-build': process.env.MSN_BUILD_STAMP ?? '' } });
}
