import { generateKeyPairSync, createSign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as protoLoader from '@grpc/proto-loader';
import { Authenticator, StaticJwksProvider, hasRole } from '../src/auth/authenticator.js';
import { testConfig } from '../src/config/config.js';
import { GENESIS_HASH, buildEnvelope, computeEntryHash, subjectFor, verifyEntries, type StoredEvent } from '../src/events/chain.js';
import { jsonToStruct, structToJson } from '../src/grpc/codec.js';
import { ERROR_CODE_NUMBER, decodeStatusDetails, toServiceError } from '../src/grpc/status.js';
import { PlatformError } from '../src/common/errors.js';
import { Metrics } from '../src/metrics/metrics.js';

function chain(n: number): StoredEvent[] {
  let prev = GENESIS_HASH; const out: StoredEvent[] = [];
  for (let i = 0; i < n; i++) {
    const env = { ...buildEnvelope({ eventType: 'task.state_changed', tenantId: 't1', actor: 'a', payload: { i } }), prevHash: prev };
    const e = { ...env, seq: i + 1, entryHash: computeEntryHash(env) };
    out.push(e); prev = e.entryHash;
  }
  return out;
}

describe('event hash chain', () => {
  it('verifies, and detects edited payloads, broken links and truncation', () => {
    const c = chain(3);
    expect(verifyEntries('t1', c, { lastHash: c[2]!.entryHash, count: 3 }).ok).toBe(true);
    expect(verifyEntries('t1', [c[0]!, { ...c[1]!, payload: { i: 99 } }, c[2]!])).toMatchObject({ ok: false, reason: 'entry_hash_mismatch', brokenAtSeq: 2 });
    expect(verifyEntries('t1', [c[0]!, c[2]!])).toMatchObject({ ok: false, reason: 'prev_hash_mismatch' });
    expect(verifyEntries('t1', c.slice(0, 2), { lastHash: c[2]!.entryHash, count: 3 })).toMatchObject({ ok: false, reason: 'count_mismatch' });
  });
  it('NATS subject msn.<tenant>.<domain>.<event> with sanitised tokens', () => {
    expect(subjectFor({ tenantId: 'acme', eventType: 'task.state_changed' })).toBe('msn.acme.task.state_changed');
    expect(subjectFor({ tenantId: 'a.b*c', eventType: 'work_item.created' })).toBe('msn.a_b_c.work_item.created');
    expect(() => buildEnvelope({ eventType: 'Bad Type', tenantId: 't', actor: 'a', payload: {} })).toThrow();
  });
});

describe('auth: OIDC JWT via JWKS + dev tokens + RBAC', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
  const sign = (claims: Record<string, unknown>, alg = 'RS256') => {
    const h = Buffer.from(JSON.stringify({ alg, kid: 'k1', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${h}.${p}.${createSign('RSA-SHA256').update(`${h}.${p}`).sign(privateKey).toString('base64url')}`;
  };
  const cfg = testConfig({ MSN_OIDC_ISSUER: 'https://idp', MSN_OIDC_AUDIENCE: 'msn', MSN_AUTH_DEV_TOKENS: 'dev1=acme:ann:admin|approver' });
  const auth = new Authenticator(cfg, new StaticJwksProvider([jwk]));
  const exp = Math.floor(Date.now() / 1000) + 600;
  it('tenant and roles come from verified claims', async () => {
    const a = await auth.authenticate(`Bearer ${sign({ iss: 'https://idp', aud: 'msn', sub: 'u1', exp, msn_tenant: 'acme', roles: ['lead'] })}`);
    expect(a).toMatchObject({ tenantId: 'acme', subject: 'u1', roles: ['lead'], kind: 'user' });
  });
  it('rejects bad signature, expiry, wrong audience, missing tenant, alg none', async () => {
    const good = sign({ iss: 'https://idp', aud: 'msn', sub: 'u1', exp, msn_tenant: 'acme' });
    await expect(auth.authenticate(`Bearer ${good.slice(0, -4)}AAAA`)).rejects.toMatchObject({ code: 'NEED_LOGIN' });
    await expect(auth.authenticate(`Bearer ${sign({ iss: 'https://idp', aud: 'msn', exp: 1, msn_tenant: 'acme' })}`)).rejects.toMatchObject({ code: 'NEED_LOGIN' });
    await expect(auth.authenticate(`Bearer ${sign({ iss: 'https://idp', aud: 'other', exp, msn_tenant: 'acme' })}`)).rejects.toMatchObject({ code: 'NEED_LOGIN' });
    await expect(auth.authenticate(`Bearer ${sign({ iss: 'https://idp', aud: 'msn', exp })}`)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp, msn_tenant: 'acme' })).toString('base64url')}.`;
    await expect(auth.authenticate(`Bearer ${none}`)).rejects.toMatchObject({ code: 'NEED_LOGIN' });
    await expect(auth.authenticate(undefined)).rejects.toMatchObject({ code: 'NEED_LOGIN' });
  });
  it('dev tokens (local/dev/test only) and role hierarchy', async () => {
    expect(await auth.authenticate('Bearer dev1')).toMatchObject({ tenantId: 'acme', roles: ['admin', 'approver'] });
    expect(() => testConfig({ MSN_ENV: 'prod', MSN_AUTH_DEV_TOKENS: 'x=a:b' })).toThrow(/dev tokens/);
    expect(hasRole({ roles: ['admin'] }, ['lead'])).toBe(true);
    expect(hasRole({ roles: ['member'] }, ['approver'])).toBe(false);
    expect(hasRole({ roles: ['platform-admin'] }, ['anything'])).toBe(true);
  });
  it('staging/prod require a non-dev MSN_GRPC_TOKEN; local/dev/test do not', () => {
    for (const env of ['staging', 'prod']) {
      expect(() => testConfig({ MSN_ENV: env })).toThrow(/MSN_GRPC_TOKEN/);
      expect(() => testConfig({ MSN_ENV: env, MSN_GRPC_TOKEN: 'msn_dev_grpc_token_123' })).toThrow(/MSN_GRPC_TOKEN/);
      expect(() => testConfig({ MSN_ENV: env, MSN_GRPC_TOKEN: 'short' })).toThrow(/MSN_GRPC_TOKEN/);
      expect(testConfig({ MSN_ENV: env, MSN_GRPC_TOKEN: 'b7Qz1xR9kLmN4pVw2sYt8uHc', MSN_TOOL_GATEWAY_GRPC_TOKEN: 'Gw7Rq2Lm9Xz4Kp8Vn3Ty' }).MSN_GRPC_TOKEN).toBe('b7Qz1xR9kLmN4pVw2sYt8uHc');
    }
    expect(testConfig({ MSN_ENV: 'local' }).MSN_GRPC_TOKEN).toBeUndefined();
  });
  it('staging/prod require the outbound Tool Gateway bearer (the gateway refuses unauthenticated gRPC there)', () => {
    for (const env of ['staging', 'prod']) {
      expect(() => testConfig({ MSN_ENV: env, MSN_GRPC_TOKEN: 'b7Qz1xR9kLmN4pVw2sYt8uHc' })).toThrow(/MSN_TOOL_GATEWAY_GRPC_TOKEN/);
      expect(() => testConfig({ MSN_ENV: env, MSN_GRPC_TOKEN: 'b7Qz1xR9kLmN4pVw2sYt8uHc', MSN_TOOL_GATEWAY_GRPC_TOKEN: 'dev-token-gateway-000' })).toThrow(/MSN_TOOL_GATEWAY_GRPC_TOKEN/);
    }
    expect(testConfig({ MSN_ENV: 'local' }).MSN_TOOL_GATEWAY_GRPC_TOKEN).toBeUndefined();
  });
  it('the bearer interceptor adds `authorization: Bearer <token>` to tool-gateway calls', async () => {
    const grpc = await import('@grpc/grpc-js');
    const { bearerClientOptions } = await import('../src/grpc/bearer.js');
    expect(bearerClientOptions(undefined, { 'grpc.x': 1 })).toEqual({ 'grpc.x': 1 });
    const seen: string[] = [];
    const server = new grpc.Server();
    const echo = { path: '/t.Echo/Ping', requestStream: false, responseStream: false, requestSerialize: (b: Buffer) => b, requestDeserialize: (b: Buffer) => b, responseSerialize: (b: Buffer) => b, responseDeserialize: (b: Buffer) => b };
    server.addService({ Ping: echo } as never, { Ping: (call: { metadata: { get(k: string): unknown[] } }, cb: (e: null, r: Buffer) => void) => { seen.push(String(call.metadata.get('authorization')[0] ?? '')); cb(null, Buffer.from('ok')); } } as never);
    const port = await new Promise<number>((res, rej) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))));
    const Client = grpc.makeGenericClientConstructor({ Ping: echo } as never, 't.Echo');
    const c = new Client(`127.0.0.1:${port}`, grpc.credentials.createInsecure(), bearerClientOptions('Gw7Rq2Lm9Xz4Kp8Vn3Ty')) as unknown as { Ping(b: Buffer, cb: (e: unknown) => void): void; close(): void };
    try { await new Promise<void>((res, rej) => c.Ping(Buffer.from('x'), (e) => (e ? rej(e) : res()))); } finally { c.close(); server.forceShutdown(); }
    expect(seen).toEqual(['Bearer Gw7Rq2Lm9Xz4Kp8Vn3Ty']);
  });
});

describe('gRPC codec + rich errors', () => {
  it('Struct round trip', () => {
    const v = { a: 1, b: 'x', c: [true, null, { d: 2 }], e: { f: [] } };
    expect(structToJson(jsonToStruct(v))).toEqual(v);
  });
  it('ErrorCode numbers match api/proto/msn/common/v1/common.proto', () => {
    const def = protoLoader.loadSync('msn/common/v1/common.proto', { includeDirs: [testConfig().MSN_PROTO_DIR] });
    const values = (def['msn.common.v1.ErrorCode'] as unknown as { type: { value: Array<{ name: string; number: number }> } }).type.value;
    for (const [k, n] of Object.entries(ERROR_CODE_NUMBER)) expect(values.find((v) => v.name === `ERROR_CODE_${k}`)?.number, k).toBe(n);
  });
  it('status details carry msn.common.v1.Error (non-retryable for PERMISSION_DENIED)', () => {
    const se = toServiceError(new PlatformError('PERMISSION_DENIED', 'nope', 'RBAC'));
    expect(se.code).toBe(7);
    const d = decodeStatusDetails(se.metadata!.get('grpc-status-details-bin')[0] as Buffer);
    expect(d).toMatchObject({ code: 7, message: 'nope', error: { code: 10, message: 'nope', hint: 'RBAC', retryable: false } });
    expect(decodeStatusDetails(toServiceError(new PlatformError('UPSTREAM_TRANSIENT', 'later')).metadata!.get('grpc-status-details-bin')[0] as Buffer).error!.retryable).toBe(true);
  });
  it('Prometheus exposition', () => {
    const m = new Metrics();
    m.httpDuration.observe({ http_route: '/v1/x' }, 0.02);
    expect(m.render()).toMatch(/http_server_request_duration_seconds_bucket\{http_route="\/v1\/x",le="0.025"\} 1/);
  });
});
