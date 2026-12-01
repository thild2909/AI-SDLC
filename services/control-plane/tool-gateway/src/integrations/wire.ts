/**
 * Composition helper (called from runtime.ts): enable the registry-backed provider for the built-in connectors.
 * Env (all optional): MSN_TOOL_INTEGRATION_REGISTRY (default true with the Postgres store), MSN_ENV (private hosts are
 * allowed only in local/dev/test), MSN_ADMIN_KEK / MSN_ADMIN_KEK_ID / MSN_ADMIN_KEK_PREVIOUS (same values as the
 * platform), MSN_TOOL_INTEGRATION_CACHE_MS (default 30000).
 */
import type { Logger } from 'pino';
import type { ToolGateway } from '../core/gateway.js';
import type { HttpClient } from '../connectors/http.js';
import type { McpTransportFactory } from '../connectors/mcp.js';
import type { Db } from '../db/pg.js';
import { BACKEND_IDS } from '../tools/catalog.js';
import { IntegrationAdminService } from './admin-service.js';
import { TenantRoutedBackend } from './connectors.js';
import { loadKeyring, PgIntegrationRegistry, type IntegrationRegistry } from './registry.js';

export interface IntegrationWiring { registry: IntegrationRegistry; admin: IntegrationAdminService }

export function wireIntegrationRegistry(gateway: ToolGateway, o: { db?: Db | undefined; registry?: IntegrationRegistry | undefined; http: HttpClient; logger: Logger; mcpTransportFactory?: McpTransportFactory | undefined; env?: Record<string, string | undefined> }): IntegrationWiring | undefined {
  const env = o.env ?? process.env;
  const enabled = !['false', '0', 'no'].includes(String(env.MSN_TOOL_INTEGRATION_REGISTRY ?? 'true').toLowerCase());
  if (!enabled || (!o.registry && !o.db)) return undefined;
  const registry = o.registry ?? new PgIntegrationRegistry(o.db!, loadKeyring(env), Number(env.MSN_TOOL_INTEGRATION_CACHE_MS ?? 30_000), (m, meta) => o.logger.warn(meta ?? {}, m));
  const allowPrivate = ['local', 'dev', 'test'].includes(env.MSN_ENV ?? 'local');
  for (const [id, kind] of [[BACKEND_IDS.jira, 'jira'], [BACKEND_IDS.githubApp, 'github_app'], [BACKEND_IDS.githubActions, 'github_actions']] as const) {
    const envBackend = gateway.backend(id);
    if (envBackend) gateway.unregisterBackend(id);
    gateway.registerBackend(new TenantRoutedBackend(id, kind, registry, o.http, envBackend, allowPrivate));
  }
  return { registry, admin: new IntegrationAdminService({ registry, http: o.http, allowPrivateHosts: allowPrivate, ...(o.mcpTransportFactory ? { mcpTransportFactory: o.mcpTransportFactory } : {}) }) };
}
