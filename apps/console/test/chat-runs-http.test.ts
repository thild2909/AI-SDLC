/**
 * HTTP-level e2e of the workspace chat run lifecycle through the real route handlers (only the session and the model
 * loop are faked): start → browser disconnects mid-answer → agent keeps working → re-attach replays the rest → Stop.
 */
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseNdjson, type ChatEvent, type WireEvent } from '../lib/chat';

const ctl = vi.hoisted(() => ({ emit: null as null | ((e: ChatEvent) => void), end: null as null | (() => void), aborted: false }));
vi.mock('@/lib/server/session', () => ({
  getVerifiedSession: async () => ({ tenant: 't1', subject: 'alice' }),
  bearer: async () => 'Bearer alice-token',
  withBearer: <T,>(_auth: string | null, fn: () => Promise<T>) => fn(),
}));
vi.mock('../lib/server/console-settings', () => ({ readSettings: async () => ({ assistant: { allowAutonomous: true } }) }));
vi.mock('../lib/server/assistant', () => ({
  runAssistant: (_req: unknown, emit: (e: ChatEvent) => void, signal: AbortSignal) => new Promise<void>((resolve) => {
    ctl.emit = emit; ctl.end = resolve;
    signal.addEventListener('abort', () => { ctl.aborted = true; resolve(); });
  }),
}));

const { POST } = await import('../app/api/chat/route');
const runRoute = await import('../app/api/chat/runs/[id]/route');
const { _resetRuns } = await import('../lib/server/chat-runs');

afterEach(() => { _resetRuns(); ctl.emit = null; ctl.end = null; ctl.aborted = false; });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const H = { origin: 'http://localhost:3000', host: 'localhost:3000', 'content-type': 'application/json' };
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

async function readN(res: Response, n: number): Promise<WireEvent[]> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const out: WireEvent[] = [];
  while (out.length < n) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const { events, rest } = parseNdjson(buf);
    buf = rest;
    out.push(...events.filter((e) => e.type !== 'ping'));
  }
  await reader.cancel().catch(() => undefined); // the browser goes away
  return out;
}

describe('workspace chat run over HTTP', () => {
  it('survives the browser leaving; re-attach gets the rest; only Stop cancels', async () => {
    const runId = 'run-http-0001';
    const conn = new AbortController();
    const res = await POST(new NextRequest('http://localhost:3000/api/chat', { method: 'POST', headers: H, signal: conn.signal,
      body: JSON.stringify({ runId, mode: 'autonomous', messages: [{ role: 'user', text: 'build it' }] }) }));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-msn-run-id')).toBe(runId);
    await tick();
    ctl.emit!({ type: 'text', delta: 'Working…' });
    const first = await readN(res, 1); // the fake model's first text
    conn.abort(); // tab closed
    const seen = Math.max(...first.map((e) => e.seq ?? -1)) + 1;
    await tick();
    expect(ctl.aborted).toBe(false); // the agent is still working

    ctl.emit!({ type: 'text', delta: ' still going' });
    const again = await runRoute.GET(new NextRequest(`http://localhost:3000/api/chat/runs/${runId}?after=${seen}`), ctx(runId));
    expect(again.status).toBe(200);
    const replay = readN(again, 2);
    await tick();
    const stop = await runRoute.DELETE(new NextRequest(`http://localhost:3000/api/chat/runs/${runId}`, { method: 'DELETE', headers: H }), ctx(runId));
    expect(await stop.json()).toEqual({ result: 'stopped' });
    const tail = await replay;
    expect(tail.map((e) => e.type)).toEqual(['text', 'stopped']);
    expect(tail[0]!.seq).toBe(seen); // exactly after what the browser had
    expect(ctl.aborted).toBe(true);
  });

  it('unknown run → 404 (console restarted); cross-origin Stop refused', async () => {
    const r = await runRoute.GET(new NextRequest('http://localhost:3000/api/chat/runs/run-missing-1'), ctx('run-missing-1'));
    expect(r.status).toBe(404);
    const d = await runRoute.DELETE(new NextRequest('http://localhost:3000/api/chat/runs/run-missing-1', { method: 'DELETE', headers: { origin: 'https://evil.example', host: 'localhost:3000' } }), ctx('run-missing-1'));
    expect(d.status).toBe(403);
  });
});
