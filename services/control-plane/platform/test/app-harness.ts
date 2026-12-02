/** Integration harness: full Nest app (Fastify inject) + gRPC on an ephemeral port, real Postgres, fake guard/orchestrator. */
import 'reflect-metadata';
import * as grpc from '@grpc/grpc-js';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { AppModule, configureApp, createAdapter } from '../src/app.module.js';
import { FakeGuardClient } from '../src/clients/guard.client.js';
import { FakeOrchestratorClient } from '../src/clients/orchestrator.client.js';
import { FakeIntelligenceAi } from '../src/clients/intelligence.client.js';
import { testConfig, type PlatformConfig } from '../src/config/config.js';
import { InMemoryOutboxSink } from '../src/events/outbox.js';
import { GrpcHost } from '../src/modules.js';
import { loadProtos, serviceCtor } from '../src/grpc/proto.js';
import { GUARD_CLIENT, INTELLIGENCE_AI, MEMORY_SOURCES, ORCHESTRATOR_CLIENT, OUTBOX_SINK, PLATFORM_CONFIG } from '../src/tokens.js';
import { SourceChangeNotifier } from '../src/clients/memory-sources.client.js';
import { uniqueTenant } from './helpers.js';

export const DB_URL = process.env.MSN_DATABASE_URL ?? 'postgresql://msn:msn_dev_password@localhost:15432/msn';

export async function dbAvailable(): Promise<boolean> {
  const c = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    const r = await c.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0010_platform.sql'`);
    return r.rowCount === 1;
  } catch { return false; } finally { await c.end().catch(() => undefined); }
}

export interface Harness {
  app: NestFastifyApplication; cfg: PlatformConfig; guard: FakeGuardClient; orchestrator: FakeOrchestratorClient; ai: FakeIntelligenceAi; tenantA: string; tenantB: string;
  inject(method: string, url: string, opts?: { token?: string; body?: unknown; headers?: Record<string, string> }): Promise<{ status: number; json: any; body: string }>;
  grpcClient(service: 'PolicyService' | 'EvidenceService' | 'WorkService' | 'InboxService' | 'EventService'): grpc.Client;
  call<T = any>(client: grpc.Client, method: string, req: unknown, md?: grpc.Metadata): Promise<T>;
  close(): Promise<void>;
}

export async function startHarness(extraEnv: Record<string, string> = {}): Promise<Harness> {
  const tenantA = uniqueTenant('ta'); const tenantB = uniqueTenant('tb');
  const cfg = testConfig({
    MSN_DATABASE_URL: DB_URL, MSN_PLATFORM_GRPC_PORT: '0', MSN_PLATFORM_GRPC_HOST: '127.0.0.1', MSN_BLOB_FS_ROOT: mkdtempSync(join(tmpdir(), 'msn-int-')),
    MSN_AUTH_DEV_TOKENS: [`tokA=${tenantA}:ann:admin|approver`, `tokC=${tenantA}:carl:approver`, `tokD=${tenantA}:dora:approver`, `tokV=${tenantA}:vic:viewer`, `tokB=${tenantB}:bob:admin|approver`].join(','),
    MSN_SERVICE_TOKEN: 'svc-secret', ...extraEnv,
  });
  const guard = new FakeGuardClient();
  const orchestrator = new FakeOrchestratorClient();
  const ai = new FakeIntelligenceAi();
  const mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PLATFORM_CONFIG).useValue(cfg)
    .overrideProvider(GUARD_CLIENT).useValue(guard)
    .overrideProvider(ORCHESTRATOR_CLIENT).useValue(orchestrator)
    .overrideProvider(INTELLIGENCE_AI).useValue(ai)
    .overrideProvider(MEMORY_SOURCES).useValue(new SourceChangeNotifier(null)) // no AI MemoryService calls from tests
    .overrideProvider(OUTBOX_SINK).useValue(new InMemoryOutboxSink())
    .compile();
  const app = mod.createNestApplication<NestFastifyApplication>(createAdapter(), { logger: false });
  await configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const port = app.get(GrpcHost).server.boundPort;
  const protos = loadProtos(cfg.MSN_PROTO_DIR);
  const clients: grpc.Client[] = [];
  return {
    app, cfg, guard, orchestrator, ai, tenantA, tenantB,
    async inject(method, url, opts = {}) {
      const res = await app.getHttpAdapter().getInstance().inject({
        method: method as 'GET', url, headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) },
        ...(opts.body !== undefined ? { payload: JSON.stringify(opts.body) } : {}),
      });
      let json: unknown;
      try { json = JSON.parse(res.body); } catch { json = undefined; }
      return { status: res.statusCode, json, body: res.body };
    },
    grpcClient(service) {
      const Ctor = serviceCtor(protos, `msn.platform.v1.${service}`);
      const c = new Ctor(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
      clients.push(c);
      return c;
    },
    call(client, method, req, md) {
      return new Promise((resolve, reject) => (client as unknown as Record<string, Function>)[method]!.call(client, req, md ?? new grpc.Metadata(), { deadline: Date.now() + 10_000 }, (e: unknown, r: unknown) => (e ? reject(e) : resolve(r as never))));
    },
    async close() { for (const c of clients) c.close(); await app.close(); },
  };
}

export const spec = (acs = ['AC-1']) => ({
  lifecycleMode: 'spec_anchored',
  body: { goal: 'Reset password by email', acceptanceCriteria: acs.map((acId) => ({ acId, statement: `${acId} holds`, verificationMethods: ['unit_test'], minProofLevel: 'P2' })) },
});
