/**
 * Audit export (docs/03 §15.1, docs/08 §11): sealed segments of each tenant's hash-chained event log are written to
 * WORM object storage (S3 Object Lock COMPLIANCE where the store supports it; SeaweedFS locally) together with the
 * chain head at export time, and recorded in events.audit_exports (append-only, migration 0058).
 *
 * Segment = JSON Lines: line 1 the manifest, then one canonical-JSON StoredEvent per line. A segment is "sealed" when
 * every event in it is older than `sealAfterSec`; segments are contiguous per tenant (`first_prev_hash` of a segment
 * equals `last_entry_hash` of the previous one), so the exported objects alone re-prove the whole chain.
 *
 * `verify` re-downloads every exported object and checks: object present, sha256 = ledger, manifest = ledger,
 * per-event entry hashes + prev links, continuity across segments, and (deep) that the rows still in the DB carry the
 * same entry hashes — an edit in either place is detected.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type pino from 'pino';
import { ulid } from 'ulid';
import type { Db, SqlExecutor } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import { canonicalJson, iso, optIso, optStr, sha256, systemClock, type Clock } from '../common/util.js';
import { SigV4 } from '../evidence/blob.js';
import { GENESIS_HASH, computeEntryHash, type StoredEvent } from './chain.js';
import { rowToEvent } from './event-store.js';

export const SEGMENT_FORMAT = 'msn.audit-segment/v1';

export interface SegmentManifest {
  format: typeof SEGMENT_FORMAT; tenantId: string; fromSeq: number; toSeq: number; entryCount: number;
  firstPrevHash: string; lastEntryHash: string; chainHeadHash: string; chainHeadSeq: number; exportedAt: string;
}

export interface AuditExportRecord {
  exportId: string; tenantId: string; fromSeq: number; toSeq: number; entryCount: number; firstPrevHash: string; lastEntryHash: string;
  objectKey: string; contentSha256: string; exportedAt: string; chainHeadHash?: string; chainHeadSeq?: number;
  objectLockMode?: 'COMPLIANCE' | 'GOVERNANCE' | 'metadata'; retainUntil?: string; verifiedAt?: string; verifyStatus?: 'ok' | 'failed'; verifyDetail?: string;
}

export type SegmentFailure =
  | 'object_missing' | 'content_hash_mismatch' | 'manifest_mismatch' | 'malformed' | 'count_mismatch' | 'prev_hash_mismatch'
  | 'entry_hash_mismatch' | 'continuity_broken' | 'db_divergence';

export interface SegmentVerification { exportId: string; ok: boolean; reason?: SegmentFailure; brokenAtSeq?: number; detail?: string }
export interface AuditVerification { tenantId: string; ok: boolean; checkedExports: number; checkedEntries: number; exports: SegmentVerification[]; verifiedAt: string }

// ------------------------------------------------------------------ segment codec (pure)
export function encodeSegment(manifest: SegmentManifest, events: readonly StoredEvent[]): Uint8Array {
  const lines = [canonicalJson(manifest), ...events.map((e) => canonicalJson(e))];
  return new TextEncoder().encode(`${lines.join('\n')}\n`);
}

export function decodeSegment(bytes: Uint8Array): { manifest: SegmentManifest; events: StoredEvent[] } {
  const lines = new TextDecoder().decode(bytes).split('\n').filter((l) => l.length > 0);
  if (!lines.length) throw new Error('empty segment');
  const manifest = JSON.parse(lines[0]!) as SegmentManifest;
  if (manifest.format !== SEGMENT_FORMAT) throw new Error(`unknown segment format ${String(manifest.format)}`);
  return { manifest, events: lines.slice(1).map((l) => JSON.parse(l) as StoredEvent) };
}

/** Verifies one exported object against its ledger row and the expected previous hash (pure). */
export function verifySegment(bytes: Uint8Array | undefined, rec: AuditExportRecord, expectedPrevHash: string): SegmentVerification {
  const fail = (reason: SegmentFailure, detail?: string, brokenAtSeq?: number): SegmentVerification =>
    ({ exportId: rec.exportId, ok: false, reason, ...(detail ? { detail } : {}), ...(brokenAtSeq !== undefined ? { brokenAtSeq } : {}) });
  if (!bytes) return fail('object_missing', rec.objectKey);
  if (sha256(bytes) !== rec.contentSha256) return fail('content_hash_mismatch');
  if (rec.firstPrevHash !== expectedPrevHash) return fail('continuity_broken', `segment starts at ${rec.firstPrevHash.slice(0, 12)}…, previous segment ended at ${expectedPrevHash.slice(0, 12)}…`, rec.fromSeq);
  let seg: ReturnType<typeof decodeSegment>;
  try { seg = decodeSegment(bytes); } catch (e) { return fail('malformed', e instanceof Error ? e.message : String(e)); }
  const m = seg.manifest;
  if (m.tenantId !== rec.tenantId || m.fromSeq !== rec.fromSeq || m.toSeq !== rec.toSeq || m.firstPrevHash !== rec.firstPrevHash || m.lastEntryHash !== rec.lastEntryHash
    || m.entryCount !== rec.entryCount || (rec.chainHeadHash !== undefined && m.chainHeadHash !== rec.chainHeadHash)) return fail('manifest_mismatch');
  if (seg.events.length !== rec.entryCount) return fail('count_mismatch', `${seg.events.length} events, ledger says ${rec.entryCount}`);
  let prev = rec.firstPrevHash;
  for (const e of seg.events) {
    if (e.tenantId !== rec.tenantId) return fail('malformed', `foreign tenant in segment at seq ${e.seq}`, e.seq);
    if (e.prevHash !== prev) return fail('prev_hash_mismatch', undefined, e.seq);
    if (computeEntryHash(e) !== e.entryHash) return fail('entry_hash_mismatch', undefined, e.seq);
    prev = e.entryHash;
  }
  if (prev !== rec.lastEntryHash) return fail('entry_hash_mismatch', 'last entry hash differs from the ledger', rec.toSeq);
  if (seg.events[0]?.seq !== rec.fromSeq || seg.events.at(-1)?.seq !== rec.toSeq) return fail('manifest_mismatch', 'seq range differs from the ledger');
  return { exportId: rec.exportId, ok: true };
}

/**
 * The longest prefix of `events` (ordered by seq, after the last export) that is sealed: every event at least
 * `sealAfterSec` old. Stops at the first unsealed event so segments never skip an entry.
 */
export function sealedPrefix(events: readonly StoredEvent[], now: Date, sealAfterSec: number): StoredEvent[] {
  const cutoff = now.getTime() - sealAfterSec * 1000;
  const out: StoredEvent[] = [];
  for (const e of events) { if (Date.parse(e.occurredAt) > cutoff) break; out.push(e); }
  return out;
}

export const segmentKey = (prefix: string, tenantId: string, fromSeq: number, toSeq: number) =>
  `${prefix.replace(/\/+$/, '')}/${tenantId}/${String(fromSeq).padStart(16, '0')}-${String(toSeq).padStart(16, '0')}.jsonl`;

// ------------------------------------------------------------------ object stores (WORM)
export interface AuditPutResult { lockMode: 'COMPLIANCE' | 'metadata' }
export interface AuditObjectStore {
  /** Writes once: an existing object with different content is a tamper signal and is refused. */
  put(key: string, bytes: Uint8Array, opts: { retainUntil: Date }): Promise<AuditPutResult>;
  get(key: string): Promise<Uint8Array | undefined>;
}

const overwriteRefused = (key: string) => new PlatformError('CONFLICT', `audit object ${key} already exists with different content (refusing to overwrite)`, 'AUDIT_OBJECT_EXISTS');

export class InMemoryAuditObjectStore implements AuditObjectStore {
  readonly objects = new Map<string, { bytes: Uint8Array; retainUntil: Date }>();
  async put(key: string, bytes: Uint8Array, opts: { retainUntil: Date }): Promise<AuditPutResult> {
    const cur = this.objects.get(key);
    if (cur && sha256(cur.bytes) !== sha256(bytes)) throw overwriteRefused(key);
    if (!cur) this.objects.set(key, { bytes: new Uint8Array(bytes), retainUntil: opts.retainUntil });
    return { lockMode: 'metadata' };
  }
  async get(key: string) { return this.objects.get(key)?.bytes; }
}

export class FilesystemAuditObjectStore implements AuditObjectStore {
  constructor(private readonly root: string) {}
  private path(key: string) {
    if (key.split('/').some((s) => s === '..' || s === '')) throw new PlatformError('BAD_INPUT', `invalid audit object key ${key}`);
    return join(this.root, ...key.split('/'));
  }
  async put(key: string, bytes: Uint8Array, opts: { retainUntil: Date }): Promise<AuditPutResult> {
    const p = this.path(key);
    const existing = await readFile(p).catch(() => undefined);
    if (existing) { if (sha256(new Uint8Array(existing)) !== sha256(bytes)) throw overwriteRefused(key); return { lockMode: 'metadata' }; }
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, bytes, { flag: 'wx', mode: 0o444 });
    await writeFile(`${p}.retention.json`, JSON.stringify({ retainUntil: opts.retainUntil.toISOString() }), { flag: 'wx' }).catch(() => undefined);
    return { lockMode: 'metadata' };
  }
  async get(key: string) { const p = this.path(key); try { await stat(p); return new Uint8Array(await readFile(p)); } catch { return undefined; } }
}

export interface S3AuditConfig { endpoint: string; bucket: string; region: string; accessKey: string; secretKey: string; objectLock: boolean }

/**
 * S3 WORM store. With `objectLock` the bucket is created with Object Lock enabled and every PUT carries
 * COMPLIANCE retention (+ Content-MD5, required by S3 for locked writes). Without it (SeaweedFS dev) the retention is
 * recorded as object metadata and the ledger marks the lock mode `metadata`.
 */
export class S3AuditObjectStore implements AuditObjectStore {
  private readonly signer: SigV4;
  private bucketReady?: Promise<void>;
  constructor(private readonly c: S3AuditConfig, private readonly fetchFn: typeof fetch = fetch) { this.signer = new SigV4(c); }
  private url(key?: string) { return new URL(`${this.c.endpoint.replace(/\/+$/, '')}/${this.c.bucket}${key ? `/${key.split('/').map(encodeURIComponent).join('/')}` : ''}`); }
  private req(method: string, url: URL, body?: Uint8Array, extra: Record<string, string> = {}) {
    const headers = this.signer.sign(method, url, extra, body ? sha256(body) : sha256(''));
    return this.fetchFn(url, { method, headers, ...(body ? { body: body as unknown as NonNullable<RequestInit['body']> } : {}) });
  }
  private ensureBucket(): Promise<void> {
    this.bucketReady ??= (async () => {
      if ((await this.req('HEAD', this.url())).ok) return;
      const res = await this.req('PUT', this.url(), undefined, this.c.objectLock ? { 'x-amz-bucket-object-lock-enabled': 'true' } : {});
      if (!res.ok && res.status !== 409) throw new PlatformError('UPSTREAM_BROKEN', `cannot create audit bucket ${this.c.bucket}: HTTP ${res.status}`);
    })().catch((e) => { this.bucketReady = undefined; throw e; });
    return this.bucketReady;
  }
  async get(key: string) {
    await this.ensureBucket();
    const res = await this.req('GET', this.url(key));
    if (res.status === 404) return undefined;
    if (!res.ok) throw new PlatformError('UPSTREAM_TRANSIENT', `S3 GET ${key}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  async put(key: string, bytes: Uint8Array, opts: { retainUntil: Date }): Promise<AuditPutResult> {
    await this.ensureBucket();
    const existing = await this.get(key);
    if (existing) {
      if (sha256(existing) !== sha256(bytes)) throw overwriteRefused(key);
      return { lockMode: this.c.objectLock ? 'COMPLIANCE' : 'metadata' };
    }
    const extra: Record<string, string> = {
      'content-type': 'application/x-ndjson',
      'x-amz-meta-msn-sha256': sha256(bytes), 'x-amz-meta-msn-retain-until': opts.retainUntil.toISOString(),
    };
    // Content-MD5 is mandatory for Object Lock writes on S3 (SeaweedFS rejects it on plain PUTs, so only when locking)
    if (this.c.objectLock) { extra['content-md5'] = createHash('md5').update(bytes).digest('base64'); extra['x-amz-object-lock-mode'] = 'COMPLIANCE'; extra['x-amz-object-lock-retain-until-date'] = opts.retainUntil.toISOString(); }
    const res = await this.req('PUT', this.url(key), bytes, extra);
    if (!res.ok) throw new PlatformError('UPSTREAM_TRANSIENT', `S3 PUT ${key}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    return { lockMode: this.c.objectLock ? 'COMPLIANCE' : 'metadata' };
  }
}

// ------------------------------------------------------------------ exporter (Postgres ledger)
export interface AuditExporterOptions { sealAfterSec: number; maxEntries: number; maxSegmentsPerRun: number; retentionDays: number; prefix: string }
export const DEFAULT_AUDIT_EXPORT_OPTIONS: AuditExporterOptions = { sealAfterSec: 300, maxEntries: 5000, maxSegmentsPerRun: 20, retentionDays: 2555, prefix: 'audit' };

type Row = Record<string, unknown>;
const EVENT_COLS = `seq, event_id, tenant_id, event_type, event_version, project_id, work_item_id, task_id, execution_id,
  actor, occurred_at, correlation_id, causation_id, idempotency_key, payload, schema_ref, prev_hash, entry_hash`;
const EXPORT_COLS = `export_id, tenant_id, from_seq, to_seq, entry_count, first_prev_hash, last_entry_hash, object_key, content_sha256, exported_at,
  chain_head_hash, chain_head_seq, object_lock_mode, retain_until, verified_at, verify_status, verify_detail`;

export function rowToExport(r: Row): AuditExportRecord {
  const x: AuditExportRecord = {
    exportId: String(r.export_id), tenantId: String(r.tenant_id), fromSeq: Number(r.from_seq), toSeq: Number(r.to_seq), entryCount: Number(r.entry_count),
    firstPrevHash: String(r.first_prev_hash), lastEntryHash: String(r.last_entry_hash), objectKey: String(r.object_key), contentSha256: String(r.content_sha256),
    exportedAt: iso(r.exported_at),
  };
  const s = (k: keyof AuditExportRecord, v: unknown) => { if (v !== null && v !== undefined) (x as unknown as Record<string, unknown>)[k] = v; };
  s('chainHeadHash', optStr(r.chain_head_hash)); s('chainHeadSeq', r.chain_head_seq === null || r.chain_head_seq === undefined ? undefined : Number(r.chain_head_seq));
  s('objectLockMode', optStr(r.object_lock_mode)); s('retainUntil', optIso(r.retain_until)); s('verifiedAt', optIso(r.verified_at));
  s('verifyStatus', optStr(r.verify_status)); s('verifyDetail', optStr(r.verify_detail));
  return x;
}

export interface AuditExportSummary { tenantId: string; exports: AuditExportRecord[]; pendingEntries: number; lastExportedSeq: number | null; lastVerifiedAt: string | null; lastVerifyStatus: 'ok' | 'failed' | null }

export class AuditExporter {
  private readonly o: AuditExporterOptions;
  constructor(private readonly db: Db, private readonly store: AuditObjectStore, opts: Partial<AuditExporterOptions> = {}, private readonly clock: Clock = systemClock,
    private readonly log?: Pick<pino.Logger, 'info' | 'warn' | 'error'>) {
    this.o = { ...DEFAULT_AUDIT_EXPORT_OPTIONS, ...opts };
  }

  /** Tenants that have a chain (owner role: cross-tenant discovery only; exports run under RLS). */
  tenants(): Promise<string[]> {
    return this.db.system(async (tx) => (await tx.query<{ tenant_id: string }>('SELECT tenant_id FROM events.chain_heads WHERE entry_count > 0 ORDER BY tenant_id')).rows.map((r) => r.tenant_id));
  }

  private async lastExport(tx: SqlExecutor): Promise<AuditExportRecord | undefined> {
    const r = await tx.query<Row>(`SELECT ${EXPORT_COLS} FROM events.audit_exports ORDER BY to_seq DESC LIMIT 1`);
    return r.rows[0] ? rowToExport(r.rows[0]) : undefined;
  }

  /** Exports the next sealed segment of one tenant; `null` when nothing is sealed yet. */
  async exportNext(tenantId: string): Promise<AuditExportRecord | null> {
    const now = this.clock.now();
    const prepared = await this.db.withTenant(tenantId, async (tx) => {
      const last = await this.lastExport(tx);
      const after = last?.toSeq ?? 0;
      const rows = (await tx.query<Row>(`SELECT ${EVENT_COLS} FROM events.event_log WHERE seq > $1 ORDER BY seq LIMIT $2`, [after, this.o.maxEntries])).rows.map(rowToEvent);
      const events = sealedPrefix(rows, now, this.o.sealAfterSec);
      if (!events.length) return null;
      const expectedPrev = last?.lastEntryHash ?? GENESIS_HASH;
      if (events[0]!.prevHash !== expectedPrev) {
        throw new PlatformError('INTERNAL', `audit chain discontinuity for tenant ${tenantId} at seq ${events[0]!.seq}: expected prev ${expectedPrev.slice(0, 12)}…`, 'AUDIT_CHAIN_BROKEN');
      }
      let prev = expectedPrev;
      for (const e of events) {
        if (e.prevHash !== prev || computeEntryHash(e) !== e.entryHash) throw new PlatformError('INTERNAL', `audit chain broken for tenant ${tenantId} at seq ${e.seq}; refusing to export`, 'AUDIT_CHAIN_BROKEN');
        prev = e.entryHash;
      }
      const head = (await tx.query<{ last_hash: string; last_seq: string | number }>('SELECT last_hash, last_seq FROM events.chain_heads WHERE tenant_id = $1', [tenantId])).rows[0];
      return { events, firstPrevHash: expectedPrev, head: { hash: head?.last_hash ?? prev, seq: Number(head?.last_seq ?? events.at(-1)!.seq) } };
    });
    if (!prepared) return null;
    const { events, firstPrevHash, head } = prepared;
    const first = events[0]!; const lastEv = events.at(-1)!;
    const manifest: SegmentManifest = {
      format: SEGMENT_FORMAT, tenantId, fromSeq: first.seq, toSeq: lastEv.seq, entryCount: events.length, firstPrevHash, lastEntryHash: lastEv.entryHash,
      chainHeadHash: head.hash, chainHeadSeq: head.seq, exportedAt: now.toISOString(),
    };
    const bytes = encodeSegment(manifest, events);
    const key = segmentKey(this.o.prefix, tenantId, first.seq, lastEv.seq);
    const retainUntil = new Date(now.getTime() + this.o.retentionDays * 86_400_000);
    const put = await this.store.put(key, bytes, { retainUntil });
    const rec: AuditExportRecord = {
      exportId: `aex_${ulid().toLowerCase()}`, tenantId, fromSeq: first.seq, toSeq: lastEv.seq, entryCount: events.length, firstPrevHash, lastEntryHash: lastEv.entryHash,
      objectKey: key, contentSha256: sha256(bytes), exportedAt: now.toISOString(), chainHeadHash: head.hash, chainHeadSeq: head.seq, objectLockMode: put.lockMode, retainUntil: retainUntil.toISOString(),
    };
    const inserted = await this.db.withTenant(tenantId, async (tx) => (await tx.query(
      `INSERT INTO events.audit_exports (export_id, tenant_id, from_seq, to_seq, entry_count, first_prev_hash, last_entry_hash, object_key, content_sha256, exported_at,
         chain_head_hash, chain_head_seq, object_lock_mode, retain_until)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (tenant_id, from_seq) DO NOTHING`,
      [rec.exportId, tenantId, rec.fromSeq, rec.toSeq, rec.entryCount, rec.firstPrevHash, rec.lastEntryHash, rec.objectKey, rec.contentSha256, rec.exportedAt,
        rec.chainHeadHash, rec.chainHeadSeq, rec.objectLockMode, rec.retainUntil])).rowCount);
    if (!inserted) return null; // another replica exported the same segment concurrently
    this.log?.info({ tenantId, fromSeq: rec.fromSeq, toSeq: rec.toSeq, entries: rec.entryCount, key }, 'audit segment exported');
    return rec;
  }

  /** Exports every sealed segment of a tenant (bounded per run). */
  async exportTenant(tenantId: string): Promise<AuditExportRecord[]> {
    const out: AuditExportRecord[] = [];
    for (let i = 0; i < this.o.maxSegmentsPerRun; i++) {
      const r = await this.exportNext(tenantId);
      if (!r) break;
      out.push(r);
    }
    return out;
  }

  /** One scheduled pass over all tenants; a failing tenant never blocks the others. */
  async sweep(): Promise<{ tenants: number; exported: number; failed: string[] }> {
    const tenants = await this.tenants();
    let exported = 0; const failed: string[] = [];
    for (const t of tenants) {
      try { exported += (await this.exportTenant(t)).length; } catch (e) {
        failed.push(t);
        this.log?.error({ tenantId: t, err: e instanceof Error ? e.message : String(e) }, 'audit export failed for tenant');
      }
    }
    return { tenants: tenants.length, exported, failed };
  }

  async summary(tenantId: string, limit = 50): Promise<AuditExportSummary> {
    return this.db.withTenant(tenantId, async (tx) => {
      const exports = (await tx.query<Row>(`SELECT ${EXPORT_COLS} FROM events.audit_exports ORDER BY to_seq DESC LIMIT $1`, [Math.min(Math.max(limit, 1), 500)])).rows.map(rowToExport);
      const lastSeq = exports[0]?.toSeq ?? 0;
      const pending = Number((await tx.query<{ n: string | number }>('SELECT count(*) AS n FROM events.event_log WHERE seq > $1', [lastSeq])).rows[0]?.n ?? 0);
      const lastVerifiedAt = exports.map((x) => x.verifiedAt).filter((v): v is string => !!v).sort().at(-1) ?? null;
      const lastRun = exports.filter((x) => x.verifiedAt === lastVerifiedAt);
      const lastVerifyStatus = lastVerifiedAt ? (lastRun.some((x) => x.verifyStatus === 'failed') ? 'failed' as const : 'ok' as const) : null;
      return { tenantId, exports, pendingEntries: pending, lastExportedSeq: exports[0]?.toSeq ?? null, lastVerifiedAt, lastVerifyStatus };
    });
  }

  /**
   * Verification routine: every exported segment (in seq order) is re-read from object storage and checked against the
   * ledger, the previous segment and (deep) the DB rows still present. Results are written to the ledger's verify columns.
   */
  async verify(tenantId: string, opts: { deep?: boolean } = {}): Promise<AuditVerification> {
    const deep = opts.deep ?? true;
    const all = await this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(`SELECT ${EXPORT_COLS} FROM events.audit_exports ORDER BY from_seq`)).rows.map(rowToExport));
    const results: SegmentVerification[] = [];
    let prev = GENESIS_HASH; let entries = 0;
    for (const rec of all) {
      let bytes: Uint8Array | undefined;
      let res: SegmentVerification;
      try { bytes = await this.store.get(rec.objectKey); res = verifySegment(bytes, rec, prev); } catch (e) {
        res = { exportId: rec.exportId, ok: false, reason: 'object_missing', detail: e instanceof Error ? e.message : String(e) };
      }
      if (res.ok && deep && bytes) {
        const seg = decodeSegment(bytes);
        const dbRows = await this.db.withTenant(tenantId, async (tx) => (await tx.query<{ seq: string | number; entry_hash: string }>(
          'SELECT seq, entry_hash FROM events.event_log WHERE seq BETWEEN $1 AND $2 ORDER BY seq', [rec.fromSeq, rec.toSeq])).rows);
        const dbBySeq = new Map(dbRows.map((r) => [Number(r.seq), r.entry_hash]));
        // rows of detached (retention) partitions may be gone from the DB; rows still present must match the export
        const diverged = seg.events.find((e) => dbBySeq.has(e.seq) && dbBySeq.get(e.seq) !== e.entryHash);
        const extra = dbRows.length > 0 && dbRows.length !== seg.events.length && dbRows.some((r) => !seg.events.some((e) => e.seq === Number(r.seq)));
        if (diverged) res = { exportId: rec.exportId, ok: false, reason: 'db_divergence', brokenAtSeq: diverged.seq, detail: 'event row differs from the exported copy' };
        else if (extra) res = { exportId: rec.exportId, ok: false, reason: 'db_divergence', detail: 'event rows inside the exported range are not in the export' };
      }
      results.push(res);
      entries += rec.entryCount;
      prev = rec.lastEntryHash;
    }
    const verifiedAt = this.clock.now().toISOString();
    await this.db.withTenant(tenantId, async (tx) => {
      for (const r of results) {
        await tx.query('UPDATE events.audit_exports SET verified_at = $2, verify_status = $3, verify_detail = $4 WHERE export_id = $1',
          [r.exportId, verifiedAt, r.ok ? 'ok' : 'failed', r.ok ? null : [r.reason, r.brokenAtSeq !== undefined ? `seq ${r.brokenAtSeq}` : '', r.detail ?? ''].filter(Boolean).join(': ')]);
      }
    });
    const ok = results.every((r) => r.ok);
    if (!ok) this.log?.error({ tenantId, failed: results.filter((r) => !r.ok) }, 'audit export verification FAILED');
    return { tenantId, ok, checkedExports: results.length, checkedEntries: entries, exports: results, verifiedAt };
  }
}

/** Fixed-interval export loop (one pass at a time; failures logged; stopped on shutdown). */
export class AuditExportLoop {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private stopped = true;
  constructor(private readonly exporter: Pick<AuditExporter, 'sweep'>, private readonly intervalMs: number, private readonly log?: Pick<pino.Logger, 'info' | 'warn'>) {}
  start() {
    if (!this.stopped || this.intervalMs <= 0) return;
    this.stopped = false;
    const run = () => {
      if (this.stopped) return;
      this.running = this.exporter.sweep().then((r) => {
        if (r.exported) this.log?.info(r, 'audit export pass');
        if (r.failed.length) this.log?.warn({ failed: r.failed }, 'audit export failed for some tenants (retried next pass)');
      }).catch((e) => this.log?.warn({ err: e instanceof Error ? e.message : String(e) }, 'audit export pass failed')).finally(() => {
        this.running = undefined;
        if (!this.stopped) this.timer = setTimeout(run, this.intervalMs);
      });
    };
    this.timer = setTimeout(run, Math.min(this.intervalMs, 30_000));
  }
  async stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); await this.running; }
}
