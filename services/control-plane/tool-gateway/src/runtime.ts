/**
 * Composition root: builds the ToolGateway with stores (Postgres / memory), governor (Redis with in-memory fallback),
 * policy + guard clients, connectors and the built-in typed tool catalog; plus background jobs (live health checks,
 * ownership GC) and MCP discovery.
 */
import { Redis } from 'ioredis';
import pino, { type Logger } from 'pino';
import { GrpcGuardClient } from './clients/guard-client.js';
import { GrpcPolicyEnforcer, PgPolicyTokenVerifier, InMemoryPolicyTokenVerifier } from './clients/policy-client.js';
import { GrpcEventSink } from './clients/event-client.js';
import type { GatewayConfig } from './config.js';
import { CircuitBreaker } from './core/circuit-breaker.js';
import { ToolGateway } from './core/gateway.js';
import { FallbackGovernor, InMemoryGovernor, RedisGovernor, type ResourceGovernor } from './core/governor.js';
import { HealthMonitor, InMemoryHealthStore, PgHealthStore } from './core/health.js';
import { InMemoryInvocationStore, PgInvocationStore } from './core/invocations.js';
import { InMemoryOutputStore, PgOutputStore } from './core/output.js';
import { InMemoryOwnershipStore, OwnershipLedger, PgOwnershipStore, type ResourceReaper } from './core/ownership.js';
import type { EgressChecker, GatewayEventSink, PolicyEnforcer, PolicyTokenVerifier, SecretScanner } from './core/ports.js';
import { ToolRegistry } from './core/registry.js';
import type { ResourceKind, ToolBackend } from './core/types.js';
import { PgDb } from './db/pg.js';
import { GitHubAppAuth } from './connectors/github/app-auth.js';
import { ghCliBackend, githubAppBackend, GITHUB_CI_OPS, GITHUB_REPO_OPS } from './connectors/github/backends.js';
import { closePr, deleteBranch } from './connectors/github/operations.js';
import { AppHttpTransport, GhCliTransport, spawnRunner, type ProcRunner } from './connectors/github/transport.js';
import { HttpClient, type FetchFn } from './connectors/http.js';
import { JiraBackend } from './connectors/jira.js';
import { McpConnector, type McpTransportFactory } from './connectors/mcp.js';
import { TenantMcpTools } from './integrations/tenant-mcp.js';
import { GrpcPlaywrightRunner, HttpPlaywrightRunner, PlaywrightBackend, type PlaywrightRunner } from './connectors/playwright.js';
import { WebFetchBackend } from './connectors/web-fetch.js';
import { webSearchBackends } from './connectors/web-search.js';
import { Metrics } from './metrics.js';
import { BACKEND_IDS, BUILTIN_TOOLS, webSearch, webSearchTool } from './tools/catalog.js';
import { wireIntegrationRegistry } from './integrations/wire.js';
import type { IntegrationRegistry } from './integrations/registry.js';
import type { IntegrationAdminService } from './integrations/admin-service.js';

export interface RuntimeOverrides {
  fetch?: FetchFn;
  policy?: PolicyEnforcer;
  policyTokens?: PolicyTokenVerifier;
  /** Audit event sink (default: platform EventService over gRPC at MSN_POLICY_ADDR). */
  events?: GatewayEventSink;
  scanner?: SecretScanner;
  egress?: EgressChecker;
  procRunner?: ProcRunner;
  mcpTransportFactory?: McpTransportFactory;
  playwrightRunner?: PlaywrightRunner;
  governor?: ResourceGovernor;
  extraBackends?: ToolBackend[];
  /** Registry of tenant integrations (platform admin module); default: Postgres-backed when the store is postgres. */
  integrationRegistry?: IntegrationRegistry;
  logger?: Logger;
}

export interface Runtime {
  config: GatewayConfig;
  gateway: ToolGateway;
  metrics: Metrics;
  logger: Logger;
  mcp: McpConnector;
  db?: PgDb;
  redis?: Redis;
  reapers: Partial<Record<ResourceKind, ResourceReaper>>;
  /** Registry-backed connectors + IntegrationAdmin gRPC service (absent when the registry is disabled). */
  integrationAdmin?: IntegrationAdminService;
  discoverMcp(): Promise<{ server: string; tools: number; error?: string }[]>;
  runHealthChecks(): Promise<void>;
  runGc(): Promise<{ tenant: string; released: number; failed: number }[]>;
  startJobs(): void;
  close(): Promise<void>;
}

export async function buildRuntime(config: GatewayConfig, o: RuntimeOverrides = {}): Promise<Runtime> {
  const logger = o.logger ?? pino({ level: config.logLevel, base: { svc: 'tool-gateway' } });
  const metrics = new Metrics();
  const closers: (() => Promise<void> | void)[] = [];

  // ---- stores
  let db: PgDb | undefined;
  if (config.store === 'postgres') {
    db = new PgDb(config.databaseUrl);
    closers.push(() => db!.close());
  }

  // ---- policy + guard
  let policy = o.policy;
  if (!policy) { const p = new GrpcPolicyEnforcer(config.policyAddr, config.policyTimeoutMs, undefined, config.platformGrpcToken); policy = p; closers.push(() => p.close()); }
  let scanner = o.scanner;
  let egress = o.egress;
  if (!scanner || !egress) {
    const g = new GrpcGuardClient(config.guardAddr, config.egressRules, config.guardTimeoutMs);
    closers.push(() => g.close());
    scanner ??= g;
    egress ??= g;
  }
  let events = o.events;
  if (!events) { const ev = new GrpcEventSink(config.policyAddr, config.policyTimeoutMs, undefined, config.platformGrpcToken); events = ev; closers.push(() => ev.close()); }
  const policyTokens = o.policyTokens ?? (db ? new PgPolicyTokenVerifier(db, config.policyTokenMaxAgeS * 1000) : new InMemoryPolicyTokenVerifier());

  // ---- governor: Redis (shared across replicas) with in-memory fallback
  let redis: Redis | undefined;
  let governor = o.governor;
  const limits = { global: { concurrency: config.governor.globalConcurrency }, perResource: { concurrency: config.governor.resourceConcurrency }, maxWaitMs: config.governor.maxWaitMs };
  if (!governor) {
    const mem = new InMemoryGovernor(limits);
    if (config.redisUrl) {
      redis = new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 2000 });
      redis.on('error', (e: Error) => logger.debug({ err: e.message }, 'redis error'));
      try { await redis.connect(); } catch (e) { logger.warn({ err: (e as Error).message }, 'redis unavailable; governor uses in-memory fallback'); }
      governor = new FallbackGovernor(new RedisGovernor(redis, limits), mem, (e) => { metrics.warnings.inc({ kind: 'governor_fallback' }); logger.warn({ err: String(e) }, 'redis governor failed; in-memory fallback'); });
      closers.push(() => { redis!.disconnect(); });
    } else governor = mem;
  }

  const health = new HealthMonitor({
    store: db ? new PgHealthStore(db) : new InMemoryHealthStore(), tenantId: config.healthTenant, freshnessMs: config.healthFreshnessS * 1000,
    onRegression: (r) => { metrics.warnings.inc({ kind: 'health_regression', backend: r.backend }); logger.error({ backend: r.backend, alertId: r.alertId, code: r.current.errorCode }, 'backend health regression (pass → fail)'); },
  });

  const registry = new ToolRegistry();
  // web.search is registered below with the configured provider order (or the unconfigured placeholder)
  for (const t of BUILTIN_TOOLS) if (t.toolId !== webSearch.toolId) registry.register(t);

  const gateway = new ToolGateway({
    registry, policy, policyTokens, scanner, health, governor, events, injection: config.injection,
    breaker: new CircuitBreaker(),
    invocations: db ? new PgInvocationStore(db) : new InMemoryInvocationStore(),
    outputStore: db ? new PgOutputStore(db) : new InMemoryOutputStore(),
    ownership: new OwnershipLedger(db ? new PgOwnershipStore(db) : new InMemoryOwnershipStore()),
    maxResponseBytes: config.maxResponseBytes,
    observer: {
      onEnvelope: (env) => {
        metrics.invocations.inc({ capability: env.capability || 'unknown', ok: String(env.ok), code: env.error?.code ?? '' });
        metrics.duration.observe({ capability: env.capability || 'unknown' }, env.elapsedMs);
      },
      onAttempt: (a) => metrics.attempts.inc({ backend: a.backend, outcome: a.ok ? 'ok' : a.skipped ? `skipped_${a.skipped}` : (a.code ?? 'error') }),
      onWarning: (msg, meta) => { metrics.warnings.inc({ kind: 'gateway' }); logger.warn(meta ?? {}, msg); },
      onResultFlagged: (env, tool) => {
        metrics.resultsFlagged.inc({ capability: tool.capability, severity: env.injection?.severity ?? 'unknown', verdict: env.injection?.policy?.verdict ?? 'none' });
        logger.warn({ event: 'tool.result_flagged', invocationId: env.invocationId, toolId: tool.toolId, score: env.injection?.score, severity: env.injection?.severity,
          kinds: [...new Set(env.injection?.findings.map((f) => f.kind) ?? [])], verdict: env.injection?.policy?.verdict, withheld: !!env.withheld }, 'tool result flagged as possible prompt injection');
      },
    },
  });

  // ---- connectors
  const http = new HttpClient({ ...(o.fetch ? { fetch: o.fetch } : {}), userAgent: 'msn-tool-gateway/0.1' });
  const webHttp = new HttpClient({ ...(o.fetch ? { fetch: o.fetch } : {}), egress, userAgent: 'msn-tool-gateway/0.1 (+policy-governed agent fetch)' });
  const reapers: Partial<Record<ResourceKind, ResourceReaper>> = {};

  if (config.github) {
    const auth = new GitHubAppAuth({ appId: config.github.appId, privateKeyPem: config.github.privateKeyPem, apiBase: config.github.apiBase, ...(config.github.installationId ? { installationId: config.github.installationId } : {}) }, http);
    const appTransport = new AppHttpTransport(auth, http);
    gateway.registerBackend(githubAppBackend(BACKEND_IDS.githubApp, auth, appTransport, GITHUB_REPO_OPS));
    gateway.registerBackend(githubAppBackend(BACKEND_IDS.githubActions, auth, appTransport, GITHUB_CI_OPS));
    if (config.github.ghCli) {
      const run = o.procRunner ?? spawnRunner;
      gateway.registerBackend(ghCliBackend(auth, new GhCliTransport(auth, run, config.github.ghPath), run, config.github.ghPath));
    }
    reapers.branch = (r) => deleteBranch(appTransport, r.externalRef);
    reapers.pr = (r) => closePr(appTransport, r.externalRef);
  }
  if (config.jira) gateway.registerBackend(new JiraBackend(config.jira, http));
  gateway.registerBackend(new WebFetchBackend(webHttp));
  // web.search: provider hosts go through the same guard egress allow-list as web.fetch (webHttp)
  const searchBackends = webSearchBackends(config.webSearch, webHttp);
  for (const b of searchBackends) gateway.registerBackend(b);
  registry.register(webSearchTool(searchBackends.map((b) => b.id)));
  if (searchBackends[0]!.id === BACKEND_IDS.webSearchUnconfigured) logger.info('web.search: no provider configured (MSN_WEB_SEARCH_SEARXNG_URL / MSN_WEB_SEARCH_BRAVE_API_KEY); capability listed as unavailable');
  // browser.qa: HTTP runner by default; MSN_PLAYWRIGHT_RUNNER=grpc ⇒ HarnessService.RunBrowserQa
  const pwRunner = o.playwrightRunner ?? (config.harnessGrpc ? new GrpcPlaywrightRunner(config.harnessGrpc.addr, config.harnessGrpc.token)
    : config.harnessSandboxUrl ? new HttpPlaywrightRunner(config.harnessSandboxUrl, http) : undefined);
  if (pwRunner) gateway.registerBackend(new PlaywrightBackend(pwRunner));
  for (const b of o.extraBackends ?? []) gateway.registerBackend(b);
  // tenant integration registry (admin module): per-tenant jira / github_app / github_actions, env config as fallback
  const integrations = wireIntegrationRegistry(gateway, { db, registry: o.integrationRegistry, http, logger, mcpTransportFactory: o.mcpTransportFactory });

  // tenant MCP servers (integrations of kind mcp_server) → per-tenant agent tools `mcpt.<server>.<tool>`
  if (integrations) {
    const tenantMcp = new TenantMcpTools(integrations.registry, gateway, {
      transportFactory: o.mcpTransportFactory, allowPrivate: ['local', 'dev', 'test'].includes(process.env.MSN_ENV ?? 'local'),
      warn: (m, meta) => logger.warn(meta ?? {}, m),
    });
    gateway.setTenantTools(tenantMcp);
    closers.push(() => tenantMcp.closeAll());
  }

  const mcp = new McpConnector(config.mcpServers, { ...(o.mcpTransportFactory ? { transportFactory: o.mcpTransportFactory } : {}), egress });
  closers.push(() => mcp.closeAll());

  const timers: NodeJS.Timeout[] = [];

  const rt: Runtime = {
    config, gateway, metrics, logger, mcp, reapers, ...(integrations ? { integrationAdmin: integrations.admin } : {}), ...(db ? { db } : {}), ...(redis ? { redis } : {}),

    async discoverMcp() {
      const out: { server: string; tools: number; error?: string }[] = [];
      for (const name of mcp.allowlisted()) {
        try {
          const specs = await mcp.discover(name);
          registry.unregisterToolset(`mcp.${name}`);
          gateway.unregisterBackend(`mcp_${name}`);
          gateway.registerBackend(mcp.backend(name));
          for (const s of specs) registry.register(s);
          out.push({ server: name, tools: specs.length });
        } catch (e) {
          logger.warn({ server: name, err: (e as Error).message }, 'MCP discovery failed');
          out.push({ server: name, tools: 0, error: (e as Error).message });
        }
      }
      return out;
    },

    async runHealthChecks() {
      for (const r of await gateway.checkHealth()) {
        if (r.evidence && !r.evidence.ok) logger.warn({ backend: r.backend, code: r.evidence.errorCode, detail: r.evidence.detail }, 'backend unhealthy');
      }
    },

    async runGc() {
      if (!db) return [];
      // tenants with expired resources (table owner bypasses RLS for this discovery query only)
      const tenants = await db.pool.query<{ tenant_id: string }>(
        'SELECT DISTINCT tenant_id FROM tools.resource_ownership WHERE released_at IS NULL AND ttl_until IS NOT NULL AND ttl_until <= now()');
      const out = [];
      for (const { tenant_id } of tenants.rows) {
        const r = await gateway.ownership.gc(tenant_id, reapers);
        if (r.failed.length) logger.warn({ tenant: tenant_id, failed: r.failed }, 'ownership GC failures');
        out.push({ tenant: tenant_id, released: r.released.length, failed: r.failed.length });
      }
      return out;
    },

    startJobs() {
      const safe = (name: string, fn: () => Promise<unknown>) => () => { fn().catch((e) => logger.warn({ job: name, err: (e as Error).message }, 'background job failed')); };
      if (config.healthIntervalS > 0) timers.push(setInterval(safe('health', () => rt.runHealthChecks()), config.healthIntervalS * 1000).unref());
      if (config.gcIntervalS > 0) timers.push(setInterval(safe('gc', () => rt.runGc()), config.gcIntervalS * 1000).unref());
    },

    async close() {
      for (const t of timers) clearInterval(t);
      for (const c of closers.reverse()) { try { await c(); } catch { /* ignore */ } }
    },
  };
  return rt;
}
