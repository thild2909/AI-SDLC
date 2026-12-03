/**
 * Registry-backed connector configuration (platform admin module, docs/modules/admin.md): reads the tenant's
 * integrations from `admin.integrations` (RLS-scoped) and decrypts their secrets from `admin.secrets` with the shared
 * key-encryption key (`MSN_ADMIN_KEK`). Envelope format and AAD are defined by the platform
 * (services/control-plane/platform/src/admin/crypto.ts): AES-256-GCM body under a DEK, DEK wrapped by the KEK, both
 * bound to `msn-admin|<tenant>|<purpose>#<secret id>`. Decrypted secrets live only in this process' memory.
 * Env-configured connectors remain the fallback when a tenant has no enabled registry entry of a kind.
 */
import { createDecipheriv, createHash } from 'node:crypto';
import type { Db } from '../db/pg.js';

export type IntegrationKind = 'github_app' | 'gitlab' | 'github_actions' | 'jira' | 'slack_webhook' | 'mcp_server';
export interface RegistryEntry {
  integrationId: string; tenantId: string; kind: IntegrationKind; name: string; enabled: boolean; version: number;
  config: Record<string, unknown>; secret?: string;
  /** Set when a stored secret exists but could not be decrypted (wrong / missing KEK): calls would go out unauthenticated. */
  secretError?: string;
}

export interface Envelope { v: 1; kid: string; wrappedDek: string; dekIv: string; dekTag: string; iv: string; tag: string; ct: string }
export interface Keyring { activeKid: string; keys: Map<string, Buffer> }

const DEV_KEK = createHash('sha256').update('msn-aisdlc/dev-only-admin-kek/v1').digest();

/** Same rules as the platform: KEK required outside local/dev/test; previous keys for rotation. */
export function loadKeyring(env: Record<string, string | undefined> = process.env): Keyring {
  const keys = new Map<string, Buffer>();
  let activeKid = env.MSN_ADMIN_KEK_ID || 'kek-1';
  if (env.MSN_ADMIN_KEK) {
    const k = Buffer.from(env.MSN_ADMIN_KEK, 'base64');
    if (k.length !== 32) throw new Error('MSN_ADMIN_KEK must be base64 of exactly 32 bytes');
    keys.set(activeKid, k);
  } else {
    const envName = env.MSN_ENV ?? 'local';
    if (!['local', 'dev', 'test'].includes(envName)) throw new Error('MSN_ADMIN_KEK is required when MSN_ENV is staging/prod');
    activeKid = 'dev-kek';
    keys.set(activeKid, DEV_KEK);
  }
  for (const entry of (env.MSN_ADMIN_KEK_PREVIOUS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = entry.indexOf(':');
    const k = Buffer.from(entry.slice(i + 1), 'base64');
    if (i <= 0 || k.length !== 32) throw new Error('MSN_ADMIN_KEK_PREVIOUS entries must be kid:base64(32 bytes)');
    keys.set(entry.slice(0, i), k);
  }
  return { activeKid, keys };
}

const unb64u = (s: string) => Buffer.from(s, 'base64url');
function gcmOpen(key: Buffer, iv: Buffer, ct: Buffer, tag: Buffer, aad: Buffer) {
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(aad); d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}
export function openEnvelope(ring: Keyring, tenantId: string, purpose: string, env: Envelope): string {
  const kek = ring.keys.get(env.kid);
  if (!kek) throw new Error(`no key-encryption key ${env.kid}`);
  const aad = Buffer.from(`msn-admin|${tenantId}|${purpose}`, 'utf8');
  const dek = gcmOpen(kek, unb64u(env.dekIv), unb64u(env.wrappedDek), unb64u(env.dekTag), aad);
  try { return gcmOpen(dek, unb64u(env.iv), unb64u(env.ct), unb64u(env.tag), aad).toString('utf8'); } finally { dek.fill(0); }
}

export interface IntegrationRegistry {
  /** All registry entries of a tenant (enabled or not), secrets decrypted. */
  entries(tenantId: string): Promise<RegistryEntry[]>;
  invalidate(tenantId?: string): number;
}

interface Row { integration_id: string; tenant_id: string; kind: IntegrationKind; name: string; enabled: boolean; version: number; config: Record<string, unknown>; secret_ref: string | null; purpose: string | null; envelope: Envelope | null }

export class PgIntegrationRegistry implements IntegrationRegistry {
  private readonly cache = new Map<string, { at: number; v: Promise<RegistryEntry[]> }>();
  constructor(private readonly db: Db, private readonly ring: Keyring, private readonly ttlMs = 30_000, private readonly warn?: (msg: string, meta?: object) => void) {}

  entries(tenantId: string): Promise<RegistryEntry[]> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.v;
    const v = this.load(tenantId);
    this.cache.set(tenantId, { at: Date.now(), v });
    v.catch(() => this.cache.delete(tenantId));
    return v;
  }

  invalidate(tenantId?: string): number {
    if (!tenantId) { const n = this.cache.size; this.cache.clear(); return n; }
    return this.cache.delete(tenantId) ? 1 : 0;
  }

  private async load(tenantId: string): Promise<RegistryEntry[]> {
    let rows: Row[];
    try {
      rows = await this.db.withTenant(tenantId, async (tx) => (await tx.query(
        `SELECT i.integration_id, i.tenant_id, i.kind, i.name, i.enabled, i.version, i.config, i.secret_ref, s.purpose, s.envelope
           FROM admin.integrations i LEFT JOIN admin.secrets s ON s.secret_id = i.secret_ref ORDER BY i.kind, i.name`)).rows as Row[]);
    } catch (e) {
      if ((e as { code?: string }).code === '42P01') return []; // migration 0022 not applied: env config only
      throw e;
    }
    return rows.map((r) => {
      const e: RegistryEntry = { integrationId: r.integration_id, tenantId: r.tenant_id, kind: r.kind, name: r.name, enabled: r.enabled, version: Number(r.version), config: r.config ?? {} };
      if (r.secret_ref && r.envelope && r.purpose) {
        try { e.secret = openEnvelope(this.ring, tenantId, `${r.purpose}#${r.secret_ref}`, r.envelope); } catch (err) {
          this.warn?.('integration secret could not be decrypted (wrong KEK?)', { integrationId: r.integration_id, err: (err as Error).message });
          e.secretError = `stored secret could not be decrypted (${(err as Error).message}): the tool gateway needs the same MSN_ADMIN_KEK as the platform`;
        }
      }
      return e;
    });
  }
}

/** In-memory registry for tests / dev without Postgres. */
export class InMemoryIntegrationRegistry implements IntegrationRegistry {
  constructor(public rows: RegistryEntry[] = []) {}
  async entries(tenantId: string) { return this.rows.filter((r) => r.tenantId === tenantId).map((r) => ({ ...r })); }
  invalidate() { return 0; }
}
