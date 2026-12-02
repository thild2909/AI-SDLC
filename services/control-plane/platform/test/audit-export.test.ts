/** Audit export segment codec + verification (pure) and the S3 WORM store's request shape. */
import { describe, expect, it } from 'vitest';
import { GENESIS_HASH, buildEnvelope, computeEntryHash, type StoredEvent } from '../src/events/chain.js';
import {
  InMemoryAuditObjectStore, S3AuditObjectStore, SEGMENT_FORMAT, decodeSegment, encodeSegment, sealedPrefix, segmentKey, verifySegment,
  type AuditExportRecord, type SegmentManifest,
} from '../src/events/audit-export.js';
import { sha256 } from '../src/common/util.js';

function chain(tenantId: string, n: number, start = 1, prev = GENESIS_HASH, at = '2026-01-01T00:00:00.000Z'): StoredEvent[] {
  const out: StoredEvent[] = [];
  for (let i = 0; i < n; i++) {
    const env = buildEnvelope({ tenantId, eventType: 'work.created', actor: 'user:a', payload: { i }, occurredAt: new Date(Date.parse(at) + i * 1000).toISOString() });
    const withPrev = { ...env, prevHash: prev };
    const e: StoredEvent = { ...withPrev, seq: start + i * 3, entryHash: computeEntryHash(withPrev) };
    out.push(e); prev = e.entryHash;
  }
  return out;
}

function segment(tenantId: string, events: StoredEvent[], firstPrev = GENESIS_HASH): { bytes: Uint8Array; rec: AuditExportRecord } {
  const m: SegmentManifest = { format: SEGMENT_FORMAT, tenantId, fromSeq: events[0]!.seq, toSeq: events.at(-1)!.seq, entryCount: events.length, firstPrevHash: firstPrev,
    lastEntryHash: events.at(-1)!.entryHash, chainHeadHash: events.at(-1)!.entryHash, chainHeadSeq: events.at(-1)!.seq, exportedAt: '2026-01-02T00:00:00.000Z' };
  const bytes = encodeSegment(m, events);
  return { bytes, rec: { exportId: 'aex_1', tenantId, fromSeq: m.fromSeq, toSeq: m.toSeq, entryCount: m.entryCount, firstPrevHash: firstPrev, lastEntryHash: m.lastEntryHash,
    objectKey: 'k', contentSha256: sha256(bytes), exportedAt: m.exportedAt, chainHeadHash: m.chainHeadHash, chainHeadSeq: m.chainHeadSeq } };
}

describe('audit segment codec', () => {
  it('round-trips manifest and events', () => {
    const evs = chain('t1', 3);
    const { bytes } = segment('t1', evs);
    const d = decodeSegment(bytes);
    expect(d.manifest.entryCount).toBe(3);
    expect(d.events.map((e) => e.entryHash)).toEqual(evs.map((e) => e.entryHash));
  });
  it('keys are tenant-scoped and seq-sortable', () => {
    expect(segmentKey('audit/', 't1', 7, 42)).toBe('audit/t1/0000000000000007-0000000000000042.jsonl');
  });
});

describe('verifySegment', () => {
  const evs = chain('t1', 4);
  it('accepts an intact segment', () => {
    const { bytes, rec } = segment('t1', evs);
    expect(verifySegment(bytes, rec, GENESIS_HASH)).toEqual({ exportId: 'aex_1', ok: true });
  });
  it('detects a missing object', () => {
    const { rec } = segment('t1', evs);
    expect(verifySegment(undefined, rec, GENESIS_HASH)).toMatchObject({ ok: false, reason: 'object_missing' });
  });
  it('detects edited bytes (content hash ≠ ledger)', () => {
    const { bytes, rec } = segment('t1', evs);
    const tampered = new TextEncoder().encode(new TextDecoder().decode(bytes).replace('"i":1', '"i":9'));
    expect(verifySegment(tampered, rec, GENESIS_HASH)).toMatchObject({ ok: false, reason: 'content_hash_mismatch' });
  });
  it('detects an edited event even when the ledger hash is rewritten too', () => {
    const forged = evs.map((e, i) => (i === 2 ? { ...e, payload: { i: 99 } } : e));
    const { bytes, rec } = segment('t1', forged);
    expect(verifySegment(bytes, rec, GENESIS_HASH)).toMatchObject({ ok: false, reason: 'entry_hash_mismatch', brokenAtSeq: forged[2]!.seq });
  });
  it('detects a dropped event (prev link broken)', () => {
    const dropped = [evs[0]!, evs[2]!, evs[3]!];
    const { bytes, rec } = segment('t1', dropped);
    expect(verifySegment(bytes, rec, GENESIS_HASH)).toMatchObject({ ok: false, reason: 'prev_hash_mismatch', brokenAtSeq: evs[2]!.seq });
  });
  it('detects discontinuity between segments', () => {
    const second = chain('t1', 2, 100, evs.at(-1)!.entryHash);
    const { bytes, rec } = segment('t1', second, evs.at(-1)!.entryHash);
    expect(verifySegment(bytes, rec, evs.at(-1)!.entryHash).ok).toBe(true);
    expect(verifySegment(bytes, rec, evs[1]!.entryHash)).toMatchObject({ ok: false, reason: 'continuity_broken' });
  });
  it('detects a manifest that disagrees with the ledger', () => {
    const { bytes, rec } = segment('t1', evs);
    expect(verifySegment(bytes, { ...rec, entryCount: 5 }, GENESIS_HASH)).toMatchObject({ ok: false, reason: 'manifest_mismatch' });
  });
});

describe('sealedPrefix', () => {
  it('stops at the first event younger than the seal window (never skips)', () => {
    const evs = chain('t1', 5, 1, GENESIS_HASH, '2026-01-01T00:00:00.000Z'); // t+0..t+4s
    const now = new Date('2026-01-01T00:00:12.500Z');
    expect(sealedPrefix(evs, now, 10).map((e) => e.seq)).toEqual([1, 4, 7]);
    expect(sealedPrefix(evs, now, 100)).toEqual([]);
  });
});

describe('WORM object stores', () => {
  it('in-memory store refuses to overwrite an object with different content', async () => {
    const s = new InMemoryAuditObjectStore();
    const until = new Date('2033-01-01');
    await s.put('a', new Uint8Array([1]), { retainUntil: until });
    await expect(s.put('a', new Uint8Array([1]), { retainUntil: until })).resolves.toEqual({ lockMode: 'metadata' });
    await expect(s.put('a', new Uint8Array([2]), { retainUntil: until })).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('S3 store sends COMPLIANCE retention + Content-MD5 and creates an object-lock bucket', async () => {
    const calls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const fake = (async (u: URL | string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url: String(u), headers: (init?.headers ?? {}) as Record<string, string> });
      if (method === 'HEAD') return new Response(null, { status: 404 });
      if (method === 'GET') return new Response('missing', { status: 404 });
      return new Response('', { status: 200 });
    }) as typeof fetch;
    const s = new S3AuditObjectStore({ endpoint: 'http://s3.local', bucket: 'msn-audit', region: 'us-east-1', accessKey: 'k', secretKey: 's', objectLock: true }, fake);
    const r = await s.put('audit/t1/a.jsonl', new TextEncoder().encode('x\n'), { retainUntil: new Date('2033-01-01T00:00:00.000Z') });
    expect(r.lockMode).toBe('COMPLIANCE');
    const bucket = calls.find((c) => c.method === 'PUT' && c.url === 'http://s3.local/msn-audit')!;
    expect(bucket.headers['x-amz-bucket-object-lock-enabled']).toBe('true');
    const put = calls.find((c) => c.method === 'PUT' && c.url.endsWith('a.jsonl'))!;
    expect(put.headers['x-amz-object-lock-mode']).toBe('COMPLIANCE');
    expect(put.headers['x-amz-object-lock-retain-until-date']).toBe('2033-01-01T00:00:00.000Z');
    expect(put.headers['content-md5']).toMatch(/==$/);
    expect(put.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
  });
});
