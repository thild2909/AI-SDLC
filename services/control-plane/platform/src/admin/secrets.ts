/**
 * Secret vault on admin.secrets: secrets are sealed with the envelope scheme of crypto.ts and referenced by id
 * (`sec_…`). The API layer only ever sees the reference; plaintext is produced only for in-process use (OIDC client
 * secret at code exchange). The tool-gateway decrypts integration secrets itself with the same KEK.
 */
import type { SqlExecutor } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import { adminId } from './audit.js';
import { open, seal, type Envelope, type Keyring } from './crypto.js';

export class SecretVault {
  constructor(private readonly ring: Keyring) {}

  async put(tx: SqlExecutor, tenantId: string, purpose: string, plaintext: string, actor: string): Promise<string> {
    const id = adminId('sec');
    const env = seal(this.ring, tenantId, `${purpose}#${id}`, plaintext);
    await tx.query('INSERT INTO admin.secrets (secret_id, tenant_id, purpose, kek_id, envelope, created_by) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, tenantId, purpose, env.kid, JSON.stringify(env), actor]);
    return id;
  }

  async reveal(tx: SqlExecutor, tenantId: string, secretId: string): Promise<string> {
    const r = await tx.query<{ purpose: string; envelope: Envelope }>('SELECT purpose, envelope FROM admin.secrets WHERE secret_id = $1', [secretId]);
    const row = r.rows[0];
    if (!row) throw new PlatformError('NOT_FOUND', `secret ${secretId} not found`);
    return open(this.ring, tenantId, `${row.purpose}#${secretId}`, row.envelope);
  }

  async remove(tx: SqlExecutor, secretId: string | null | undefined) {
    if (secretId) await tx.query('DELETE FROM admin.secrets WHERE secret_id = $1', [secretId]);
  }

  /** Seal a short-lived value that is not a stored secret (PKCE verifier). */
  sealValue(tenantId: string, purpose: string, plaintext: string): Envelope { return seal(this.ring, tenantId, purpose, plaintext); }
  openValue(tenantId: string, purpose: string, env: Envelope): string { return open(this.ring, tenantId, purpose, env); }
}
