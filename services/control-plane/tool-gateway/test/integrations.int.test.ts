/** PgIntegrationRegistry against the compose Postgres (admin.* from migration 0022): decrypt + RLS. Skipped when down. */
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { PgDb } from '../src/db/pg.js';
import { loadKeyring, PgIntegrationRegistry } from '../src/integrations/registry.js';

const URL = process.env['MSN_DATABASE_URL'] ?? 'postgresql://msn:msn_dev_password@localhost:15432/msn';
const available = await (async () => {
  const c = new pg.Client({ connectionString: URL, connectionTimeoutMillis: 2000 });
  try { await c.connect(); return (await c.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0022_admin.sql'`)).rowCount === 1; } catch { return false; } finally { await c.end().catch(() => undefined); }
})();

// platform-sealed fixture (see integrations.test.ts): tenant tg-fixture-tenant, purpose integration:jira, KEK 32 × 0x0b
const ENVELOPE = '{"v":1,"alg":"A256GCM+A256GCMKW","kid":"fixture-kek","wrappedDek":"AwanPaK_6Bez3By3WjBTv_Lp0ueap-UNMZfwUouECjs","dekIv":"I2dfWk6NObgx29XD","dekTag":"UXLY4mODzK3bzNJbzDRHfQ","iv":"vVCMNTQyExezCNAI","tag":"Aw-hzJJaD4TdPEwlXbSZcg","ct":"0wX0mdAoVsnCofyJlpyTgWBoPh3oIvba"}';
const T = 'tg-fixture-tenant';

describe.skipIf(!available)('PgIntegrationRegistry (Postgres, RLS)', () => {
  const db = new PgDb(URL, { max: 2 });
  afterAll(async () => { await db.close(); });

  it('reads the tenant registry and decrypts secrets with the shared KEK; other tenants see nothing', async () => {
    await db.withTenant(T, async (tx) => {
      await tx.query(`INSERT INTO admin.secrets (secret_id, tenant_id, purpose, kek_id, envelope, created_by) VALUES ('sec_01fixturefixturefixturefixtu', $1, 'integration:jira', 'fixture-kek', $2, 'test') ON CONFLICT DO NOTHING`, [T, ENVELOPE]);
      await tx.query(`INSERT INTO admin.integrations (integration_id, tenant_id, kind, name, enabled, config, secret_ref, created_by) VALUES ('int_01fixturefixturefixturefixtu', $1, 'jira', 'Fixture Jira', true, '{"baseUrl":"https://fixture.atlassian.test","email":"bot@fixture.test","authKind":"basic"}', 'sec_01fixturefixturefixturefixtu', 'test') ON CONFLICT DO NOTHING`, [T]);
    });
    const reg = new PgIntegrationRegistry(db, loadKeyring({ MSN_ENV: 'prod', MSN_ADMIN_KEK: Buffer.alloc(32, 11).toString('base64'), MSN_ADMIN_KEK_ID: 'fixture-kek' }), 60_000);
    const rows = await reg.entries(T);
    expect(rows.find((r) => r.integrationId === 'int_01fixturefixturefixturefixtu')).toMatchObject({ kind: 'jira', enabled: true, secret: 'jira-token-from-platform', config: { baseUrl: 'https://fixture.atlassian.test' } });
    expect(await reg.entries('tg-other-tenant')).toEqual([]);
    expect(reg.invalidate(T)).toBe(1);
    // wrong KEK: entry still listed, secret absent (never a garbage value)
    const wrong = new PgIntegrationRegistry(db, loadKeyring({ MSN_ENV: 'test' }), 0);
    expect((await wrong.entries(T)).find((r) => r.integrationId === 'int_01fixturefixturefixturefixtu')?.secret).toBeUndefined();
  });
});
