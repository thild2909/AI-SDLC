import { afterEach, describe, expect, it } from 'vitest';
import { isTerminal, parseNdjson, type ChatEvent, type WireEvent } from '../lib/chat';
import { _resetRuns, getRun, startRun, stopRun, subscribe, MAX_ACTIVE_PER_OWNER } from '../lib/server/chat-runs';
import { runTurn } from '../lib/server/chat-turn';
import type { runAssistant } from '../lib/server/assistant';

afterEach(() => _resetRuns());

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Read a subscription until it closes (or `limit` events). */
async function read(stream: ReadableStream<Uint8Array>, limit = Infinity): Promise<WireEvent[]> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const out: WireEvent[] = [];
  while (out.length < limit) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const { events, rest } = parseNdjson(buf);
    buf = rest;
    out.push(...events.filter((e) => e.type !== 'ping'));
  }
  await reader.cancel().catch(() => undefined);
  return out;
}

/** A controllable assistant loop: emits on demand, ends when told or when aborted. */
function manual() {
  let emit: (e: ChatEvent) => void = () => {};
  let end: () => void = () => {};
  let aborted = false;
  const exec = (e: (x: ChatEvent) => void, signal: AbortSignal) => new Promise<void>((resolve) => {
    emit = e; end = resolve;
    signal.addEventListener('abort', () => { aborted = true; resolve(); });
  });
  return { exec, emit: (e: ChatEvent) => emit(e), end: () => end(), get aborted() { return aborted; } };
}

describe('chat runs (server-side, independent of the browser)', () => {
  it('keeps running when the browser disconnects, and a re-attach resumes exactly after the last event', async () => {
    const m = manual();
    const started = startRun('run-aaaaaaaa', 'u1', m.exec);
    expect(started.ok).toBe(true);
    const run = getRun('run-aaaaaaaa', 'u1')!;
    const conn = new AbortController();
    const first = read(subscribe(run, 0, conn.signal), 2);
    await tick();
    m.emit({ type: 'text', delta: 'a' });
    m.emit({ type: 'text', delta: 'b' });
    const got = await first;
    expect(got.map((e) => e.seq)).toEqual([0, 1]);
    conn.abort(); // tab closed / page switched
    m.emit({ type: 'text', delta: 'c' });
    expect(m.aborted).toBe(false); // the agent keeps working
    const rest = read(subscribe(run, 2, new AbortController().signal));
    await tick();
    m.emit({ type: 'done', stopReason: 'end_turn', model: 'x' });
    m.end();
    const tail = await rest;
    expect(tail.map((e) => [e.type, e.seq])).toEqual([['text', 2], ['done', 3]]);
    expect(run.finished).toBe(true);
  });

  it('Stop cancels the run on the server with one terminal `stopped` event', async () => {
    const m = manual();
    startRun('run-bbbbbbbb', 'u1', m.exec);
    m.emit({ type: 'text', delta: 'x' });
    expect(stopRun('run-bbbbbbbb', 'u1')).toBe('stopped');
    await tick();
    expect(m.aborted).toBe(true);
    const ev = getRun('run-bbbbbbbb', 'u1')!.events;
    expect(ev.filter(isTerminal)).toEqual([{ type: 'stopped' }]);
    expect(ev.at(-1)).toEqual({ type: 'stopped' });
  });

  it('a Stop that arrives before the run started cancels it at once', async () => {
    expect(stopRun('run-cccccccc', 'u1')).toBe('pending');
    const m = manual();
    startRun('run-cccccccc', 'u1', m.exec);
    expect(getRun('run-cccccccc', 'u1')!.events).toEqual([{ type: 'stopped' }]);
  });

  it('runs are private to their owner', () => {
    const m = manual();
    startRun('run-dddddddd', 'u1', m.exec);
    expect(getRun('run-dddddddd', 'u2')).toBeNull();
    expect(stopRun('run-dddddddd', 'u2')).toBe('pending');
    expect(m.aborted).toBe(false);
    expect(startRun('run-dddddddd', 'u2', m.exec)).toMatchObject({ ok: false, status: 409 });
  });

  it('always ends with a terminal event, and bounds concurrent runs per user', async () => {
    startRun('run-eeeeeeee', 'u1', async () => {});
    await tick();
    expect(getRun('run-eeeeeeee', 'u1')!.events.at(-1)).toMatchObject({ type: 'error', code: 'INTERNAL' });
    for (let i = 0; i < MAX_ACTIVE_PER_OWNER; i++) expect(startRun(`run-ffffff${i}x`, 'u3', manual().exec).ok).toBe(true);
    expect(startRun('run-gggggggg', 'u3', manual().exec)).toMatchObject({ ok: false, status: 429 });
  });
});

describe('runTurn (autonomous continuation on the server)', () => {
  const req = (mode: 'supervised' | 'autonomous') => ({ mode, messages: [{ role: 'user' as const, text: 'ship it' }] });
  const fake = (outcomes: string[]) => {
    const seen: string[][] = [];
    const run: typeof runAssistant = async (r, emit) => {
      seen.push(r.messages.map((m) => m.text));
      const outcome = outcomes[seen.length - 1] ?? 'achieved';
      emit({ type: 'text', delta: `round ${seen.length}` });
      emit({ type: 'evaluation', evaluation: { outcome, summary: '', verified: [], openIssues: [] } as never });
      emit({ type: 'done', stopReason: 'end_turn', model: 'm' });
    };
    return { run, seen };
  };

  it('autonomous: resumes an unfinished goal without the browser, one final `done`', async () => {
    const f = fake(['partially_achieved', 'blocked', 'achieved']);
    const out: ChatEvent[] = [];
    await runTurn(req('autonomous'), (e) => out.push(e), new AbortController().signal, { owner: 'u', tenant: null, run: f.run, settings: { allowAutonomous: true } });
    expect(f.seen).toHaveLength(3);
    expect(f.seen[1]!.at(-1)).toMatch(/Autonomous continuation 1\//);
    expect(out.filter((e) => e.type === 'done')).toHaveLength(1);
    expect(out.at(-1)!.type).toBe('done');
    expect(out.filter((e) => e.type === 'continuation')).toHaveLength(2);
  });

  it('supervised (or autonomous disabled by the admin): a single round', async () => {
    for (const [mode, allow] of [['supervised', true], ['autonomous', false]] as const) {
      const f = fake(['partially_achieved']);
      const out: ChatEvent[] = [];
      await runTurn(req(mode), (e) => out.push(e), new AbortController().signal, { owner: 'u', tenant: null, run: f.run, settings: { allowAutonomous: allow } });
      expect(f.seen).toHaveLength(1);
      expect(out.at(-1)!.type).toBe('done');
    }
  });

  it('stops continuing after a Stop', async () => {
    const ctrl = new AbortController();
    const f = fake(['partially_achieved', 'partially_achieved']);
    const run: typeof runAssistant = async (r, emit, signal, ...rest) => { await f.run(r, emit, signal, ...rest); ctrl.abort(); };
    await runTurn(req('autonomous'), () => {}, ctrl.signal, { owner: 'u', tenant: null, run, settings: { allowAutonomous: true } });
    expect(f.seen).toHaveLength(1);
  });
});
