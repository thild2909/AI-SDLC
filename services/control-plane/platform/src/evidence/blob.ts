/**
 * Content-addressed, immutable blob storage for evidence artifacts (docs/03 §9.2): address = sha256(bytes),
 * reads verify the hash, keys `<prefix>/<tenant>/<ab>/<sha>`, object lock for T3+ (locked blobs cannot be deleted).
 * Drivers: local filesystem, and S3-compatible storage through a minimal SigV4 client (no AWS SDK dependency).
 */
import { createHash, createHmac } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atLeast, type RiskTier } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';

export interface BlobPutOptions { contentType?: string; objectLock?: boolean; retainUntil?: Date }
export interface BlobRef { sha256: string; key: string; sizeBytes: number; contentType?: string; objectLock: boolean }
export interface PresignedUpload { uploadUrl: string; headers: Record<string, string>; key: string }
export interface BlobStore {
  put(tenantId: string, bytes: Uint8Array, opts?: BlobPutOptions): Promise<BlobRef>;
  get(tenantId: string, sha256: string): Promise<Uint8Array>;
  has(tenantId: string, sha256: string): Promise<boolean>;
  delete(tenantId: string, sha256: string): Promise<void>;
  key(tenantId: string, sha256: string): string;
  presignPut?(tenantId: string, sha256: string, contentType: string, ttlSec: number): Promise<PresignedUpload>;
}

export const objectLockRequired = (tier: RiskTier) => atLeast.risk(tier, 'T3');
const SHA_RE = /^[0-9a-f]{64}$/;
const TENANT_RE = /^[A-Za-z0-9_.-]{1,128}$/;
export const sha256Hex = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
export function blobKey(tenantId: string, sha: string): string {
  if (!TENANT_RE.test(tenantId) || tenantId === '.' || tenantId === '..') throw new PlatformError('BAD_INPUT', `invalid tenant id for blob key: ${tenantId}`);
  if (!SHA_RE.test(sha)) throw new PlatformError('BAD_INPUT', `invalid sha256 address: ${sha}`);
  return `${tenantId}/${sha.slice(0, 2)}/${sha}`;
}
function verify(sha: string, bytes: Uint8Array): Uint8Array {
  const actual = sha256Hex(bytes);
  if (actual !== sha) throw new PlatformError('INTERNAL', `blob ${sha} failed integrity check (content hashes to ${actual})`, 'BLOB_INTEGRITY');
  return bytes;
}
const notFound = (sha: string) => new PlatformError('NOT_FOUND', `blob ${sha} not found`, 'BLOB_NOT_FOUND');
const locked = (sha: string) => new PlatformError('PERMISSION_DENIED', `blob ${sha} is under object lock`, 'BLOB_LOCKED');

// ------------------------------------------------------------------ filesystem
export class FilesystemBlobStore implements BlobStore {
  constructor(private readonly root: string) {}
  key(tenantId: string, sha: string) { return blobKey(tenantId, sha); }
  private path(t: string, sha: string) { return join(this.root, ...blobKey(t, sha).split('/')); }
  private async exists(p: string) { try { await stat(p); return true; } catch { return false; } }
  async put(tenantId: string, bytes: Uint8Array, opts: BlobPutOptions = {}): Promise<BlobRef> {
    const sha = sha256Hex(bytes);
    const p = this.path(tenantId, sha);
    await mkdir(dirname(p), { recursive: true });
    if (!(await this.exists(p))) {
      const tmp = `${p}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await writeFile(tmp, bytes);
      await rename(tmp, p).catch(async (e) => { await unlink(tmp).catch(() => undefined); if (!(await this.exists(p))) throw e; });
    }
    let isLocked = await this.exists(`${p}.lock`);
    if (opts.objectLock && !isLocked) { await writeFile(`${p}.lock`, JSON.stringify({ retainUntil: opts.retainUntil?.toISOString() ?? null })); await chmod(p, 0o444).catch(() => undefined); isLocked = true; }
    return { sha256: sha, key: blobKey(tenantId, sha), sizeBytes: bytes.byteLength, objectLock: isLocked, ...(opts.contentType ? { contentType: opts.contentType } : {}) };
  }
  async get(tenantId: string, sha: string) {
    let bytes: Buffer;
    try { bytes = await readFile(this.path(tenantId, sha)); } catch { throw notFound(sha); }
    return verify(sha, new Uint8Array(bytes));
  }
  async has(tenantId: string, sha: string) { return this.exists(this.path(tenantId, sha)); }
  async delete(tenantId: string, sha: string) {
    const p = this.path(tenantId, sha);
    if (await this.exists(`${p}.lock`)) throw locked(sha);
    await unlink(p).catch(() => undefined);
  }
}

// ------------------------------------------------------------------ S3 (SigV4)
export interface S3Config { endpoint: string; publicEndpoint?: string; bucket: string; region: string; accessKey: string; secretKey: string; prefix?: string; objectLockHeaders?: boolean; defaultRetentionDays?: number }

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
const amzDate = (d: Date) => d.toISOString().replace(/[:-]|\.\d{3}/g, '');

/** Minimal AWS Signature V4 signer (path-style requests, query presigning). */
export class SigV4 {
  constructor(private readonly c: Pick<S3Config, 'region' | 'accessKey' | 'secretKey'>, private readonly service = 's3') {}
  private signingKey(date: string) { return hmac(hmac(hmac(hmac(`AWS4${this.c.secretKey}`, date), this.c.region), this.service), 'aws4_request'); }
  private canonical(method: string, url: URL, headers: Record<string, string>, payloadHash: string, signed: string[]) {
    const query = [...url.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)] as const).sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b))).map(([k, v]) => `${k}=${v}`).join('&');
    const path = url.pathname.split('/').map((s) => enc(decodeURIComponent(s))).join('/');
    return [method, path || '/', query, signed.map((h) => `${h}:${headers[h]!.trim()}\n`).join(''), signed.join(';'), payloadHash].join('\n');
  }
  /** Returns headers to send (incl. Authorization). `headers` keys must be lower-case. */
  sign(method: string, url: URL, headers: Record<string, string>, payloadHash: string, now = new Date()): Record<string, string> {
    const t = amzDate(now); const date = t.slice(0, 8);
    const h: Record<string, string> = { ...headers, host: url.host, 'x-amz-date': t, 'x-amz-content-sha256': payloadHash };
    const signed = Object.keys(h).map((k) => k.toLowerCase()).sort();
    const scope = `${date}/${this.c.region}/${this.service}/aws4_request`;
    const sts = ['AWS4-HMAC-SHA256', t, scope, sha256Hex(this.canonical(method, url, h, payloadHash, signed))].join('\n');
    const sig = hmac(this.signingKey(date), sts).toString('hex');
    return { ...h, authorization: `AWS4-HMAC-SHA256 Credential=${this.c.accessKey}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${sig}` };
  }
  /** Query-string presigned URL; `signedHeaders` (lower-case) must be sent verbatim by the uploader. */
  presign(method: string, url: URL, ttlSec: number, signedHeaders: Record<string, string> = {}, now = new Date()): string {
    const t = amzDate(now); const date = t.slice(0, 8);
    const scope = `${date}/${this.c.region}/${this.service}/aws4_request`;
    const h: Record<string, string> = { ...signedHeaders, host: url.host };
    const signed = Object.keys(h).sort();
    const u = new URL(url.toString());
    u.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
    u.searchParams.set('X-Amz-Credential', `${this.c.accessKey}/${scope}`);
    u.searchParams.set('X-Amz-Date', t);
    u.searchParams.set('X-Amz-Expires', String(ttlSec));
    u.searchParams.set('X-Amz-SignedHeaders', signed.join(';'));
    const sts = ['AWS4-HMAC-SHA256', t, scope, sha256Hex(this.canonical(method, u, h, signedHeaders['x-amz-content-sha256'] ?? 'UNSIGNED-PAYLOAD', signed))].join('\n');
    u.searchParams.set('X-Amz-Signature', hmac(this.signingKey(date), sts).toString('hex'));
    return u.toString();
  }
}

const EMPTY_SHA = sha256Hex('');

export class S3BlobStore implements BlobStore {
  private readonly signer: SigV4;
  private bucketReady?: Promise<void>;
  constructor(private readonly c: S3Config, private readonly fetchFn: typeof fetch = fetch) { this.signer = new SigV4(c); }
  key(tenantId: string, sha: string) { return `${this.c.prefix ? `${this.c.prefix.replace(/\/+$/, '')}/` : ''}${blobKey(tenantId, sha)}`; }
  private url(key?: string, base = this.c.endpoint) { return new URL(`${base.replace(/\/+$/, '')}/${this.c.bucket}${key ? `/${key}` : ''}`); }
  private async req(method: string, url: URL, body?: Uint8Array, extra: Record<string, string> = {}) {
    const payloadHash = body ? sha256Hex(body) : EMPTY_SHA;
    const headers = this.signer.sign(method, url, extra, payloadHash);
    const res = await this.fetchFn(url, { method, headers, ...(body ? { body: body as unknown as NonNullable<RequestInit['body']> } : {}) });
    return res;
  }
  async ensureBucket(): Promise<void> {
    this.bucketReady ??= (async () => {
      const head = await this.req('HEAD', this.url());
      if (head.ok) return;
      const res = await this.req('PUT', this.url());
      if (!res.ok && res.status !== 409) throw new PlatformError('UPSTREAM_BROKEN', `cannot create bucket ${this.c.bucket}: HTTP ${res.status} ${await res.text()}`);
    })().catch((e) => { this.bucketReady = undefined; throw e; });
    return this.bucketReady;
  }
  private async head(key: string): Promise<Headers | undefined> {
    const res = await this.req('HEAD', this.url(key));
    if (res.status === 404) return undefined;
    if (!res.ok) throw new PlatformError('UPSTREAM_TRANSIENT', `S3 HEAD ${key}: HTTP ${res.status}`);
    return res.headers;
  }
  async put(tenantId: string, bytes: Uint8Array, opts: BlobPutOptions = {}): Promise<BlobRef> {
    await this.ensureBucket();
    const sha = sha256Hex(bytes);
    const key = this.key(tenantId, sha);
    const existing = await this.head(key);
    const wasLocked = existing?.get('x-amz-meta-msn-lock') === '1' || !!existing?.get('x-amz-object-lock-mode');
    if (!existing || (opts.objectLock && !wasLocked)) {
      const extra: Record<string, string> = { 'content-type': opts.contentType ?? 'application/octet-stream', 'x-amz-meta-msn-sha256': sha };
      if (opts.objectLock) {
        extra['x-amz-meta-msn-lock'] = '1';
        if (this.c.objectLockHeaders) {
          extra['x-amz-object-lock-mode'] = 'COMPLIANCE';
          extra['x-amz-object-lock-retain-until-date'] = (opts.retainUntil ?? new Date(Date.now() + (this.c.defaultRetentionDays ?? 2555) * 86_400_000)).toISOString();
        }
      }
      const res = await this.req('PUT', this.url(key), bytes, extra);
      if (!res.ok) throw new PlatformError('UPSTREAM_TRANSIENT', `S3 PUT ${key}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    }
    return { sha256: sha, key, sizeBytes: bytes.byteLength, objectLock: !!opts.objectLock || wasLocked, ...(opts.contentType ? { contentType: opts.contentType } : {}) };
  }
  async get(tenantId: string, sha: string) {
    const res = await this.req('GET', this.url(this.key(tenantId, sha)));
    if (res.status === 404) throw notFound(sha);
    if (!res.ok) throw new PlatformError('UPSTREAM_TRANSIENT', `S3 GET: HTTP ${res.status}`);
    return verify(sha, new Uint8Array(await res.arrayBuffer()));
  }
  async has(tenantId: string, sha: string) { return (await this.head(this.key(tenantId, sha))) !== undefined; }
  async delete(tenantId: string, sha: string) {
    const key = this.key(tenantId, sha);
    const h = await this.head(key);
    if (!h) return;
    if (h.get('x-amz-meta-msn-lock') === '1' || h.get('x-amz-object-lock-mode')) throw locked(sha);
    const res = await this.req('DELETE', this.url(key));
    if (!res.ok && res.status !== 404) throw new PlatformError('UPSTREAM_TRANSIENT', `S3 DELETE: HTTP ${res.status}`);
  }
  /** Presigned PUT bound to the content hash: the uploader must send `x-amz-content-sha256: <sha>` (S3 rejects other bytes). */
  async presignPut(tenantId: string, sha: string, contentType: string, ttlSec: number): Promise<PresignedUpload> {
    await this.ensureBucket();
    const key = this.key(tenantId, sha);
    const headers = { 'content-type': contentType || 'application/octet-stream', 'x-amz-content-sha256': sha, 'x-amz-meta-msn-sha256': sha };
    const uploadUrl = this.signer.presign('PUT', this.url(key, this.c.publicEndpoint ?? this.c.endpoint), ttlSec, headers);
    return { uploadUrl, headers, key };
  }
}
