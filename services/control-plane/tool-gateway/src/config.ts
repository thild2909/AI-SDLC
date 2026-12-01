/** Typed configuration from environment (CONVENTIONS rule 7). Operational settings only — behaviour lives in code. */
import { readFileSync } from 'node:fs';
import { z } from 'zod/v4';

const bool = z.enum(['true', 'false', '1', '0', 'yes', 'no']).transform((v) => v === 'true' || v === '1' || v === 'yes');
const list = z.string().transform((s) => s.split(/[;\n]/).map((x) => x.trim()).filter(Boolean));

const McpServerSchema = z.object({
  name: z.string().regex(/^[a-z0-9_]{1,40}$/),
  transport: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('stdio'), command: z.string().min(1), args: z.array(z.string()).optional(), env: z.record(z.string(), z.string()).optional(), cwd: z.string().optional() }),
    z.object({ kind: z.literal('http'), url: z.string().url(), headers: z.record(z.string(), z.string()).optional() }),
  ]),
  trust: z.enum(['high', 'medium', 'low']).optional(),
  posture: z.number().int().min(0).max(3).optional(),
  toolAllowlist: z.array(z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const EnvSchema = z.object({
  MSN_TOOL_GATEWAY_PORT: z.coerce.number().int().min(0).max(65535).default(50081),
  MSN_TOOL_GATEWAY_HOST: z.string().default('0.0.0.0'),
  MSN_TOOL_GATEWAY_HTTP_PORT: z.coerce.number().int().min(0).max(65535).default(8081),
  MSN_TOOL_STORE: z.enum(['postgres', 'memory']).default('postgres'),
  MSN_DATABASE_URL: z.string().default('postgresql://msn:msn_dev_password@localhost:15432/msn'),
  MSN_REDIS_URL: z.string().default('redis://:msn_dev_password@localhost:56379/0'),
  MSN_REDIS_ENABLED: bool.default(true),
  MSN_POLICY_ADDR: z.string().default('localhost:50071'),
  MSN_GUARD_ADDR: z.string().default('localhost:50091'),
  MSN_POLICY_TIMEOUT_MS: z.coerce.number().int().positive().default(3000),
  MSN_GUARD_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),
  MSN_TOOL_EGRESS_RULES: list.default([]),
  MSN_HEALTH_TENANT: z.string().default('platform'),
  MSN_TOOL_HEALTH_INTERVAL_S: z.coerce.number().int().min(0).default(600),
  MSN_TOOL_HEALTH_FRESHNESS_S: z.coerce.number().int().positive().default(3600),
  MSN_TOOL_GC_INTERVAL_S: z.coerce.number().int().min(0).default(900),
  MSN_TOOL_MAX_RESPONSE_BYTES: z.coerce.number().int().positive().default(80 * 1024),
  MSN_TOOL_GOV_GLOBAL_CONCURRENCY: z.coerce.number().int().positive().default(16),
  MSN_TOOL_GOV_RESOURCE_CONCURRENCY: z.coerce.number().int().positive().default(4),
  MSN_TOOL_GOV_MAX_WAIT_MS: z.coerce.number().int().positive().default(10_000),
  MSN_POLICY_TOKEN_MAX_AGE_S: z.coerce.number().int().positive().default(1800),
  MSN_GITHUB_APP_ID: z.string().optional(),
  MSN_GITHUB_APP_PRIVATE_KEY: z.string().optional(),
  MSN_GITHUB_APP_PRIVATE_KEY_FILE: z.string().optional(),
  MSN_GITHUB_API_URL: z.string().url().default('https://api.github.com'),
  MSN_GITHUB_INSTALLATION_ID: z.coerce.number().int().positive().optional(),
  MSN_GH_CLI_ENABLED: bool.default(true),
  MSN_GH_CLI_PATH: z.string().default('gh'),
  MSN_JIRA_BASE_URL: z.string().url().optional(),
  MSN_JIRA_EMAIL: z.string().optional(),
  MSN_JIRA_API_TOKEN: z.string().optional(),
  MSN_JIRA_BEARER_TOKEN: z.string().optional(),
  MSN_HARNESS_SANDBOX_URL: z.string().url().optional(),
  MSN_TOOL_MCP_SERVERS: z.string().optional(),
  MSN_LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
});

export type McpServerEnv = z.infer<typeof McpServerSchema>;

export interface GatewayConfig {
  grpcPort: number;
  grpcHost: string;
  httpPort: number;
  store: 'postgres' | 'memory';
  databaseUrl: string;
  redisUrl?: string;
  policyAddr: string;
  guardAddr: string;
  policyTimeoutMs: number;
  guardTimeoutMs: number;
  egressRules: string[];
  healthTenant: string;
  healthIntervalS: number;
  healthFreshnessS: number;
  gcIntervalS: number;
  maxResponseBytes: number;
  governor: { globalConcurrency: number; resourceConcurrency: number; maxWaitMs: number };
  policyTokenMaxAgeS: number;
  github?: { appId: string; privateKeyPem: string; apiBase: string; installationId?: number; ghCli: boolean; ghPath: string };
  jira?: { baseUrl: string; email?: string; apiToken?: string; bearerToken?: string };
  harnessSandboxUrl?: string;
  mcpServers: McpServerEnv[];
  logLevel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const e = EnvSchema.parse(env);
  let pem = e.MSN_GITHUB_APP_PRIVATE_KEY;
  if (!pem && e.MSN_GITHUB_APP_PRIVATE_KEY_FILE) pem = readFileSync(e.MSN_GITHUB_APP_PRIVATE_KEY_FILE, 'utf8');
  const mcpServers = e.MSN_TOOL_MCP_SERVERS ? z.array(McpServerSchema).parse(JSON.parse(e.MSN_TOOL_MCP_SERVERS)) : [];
  const cfg: GatewayConfig = {
    grpcPort: e.MSN_TOOL_GATEWAY_PORT, grpcHost: e.MSN_TOOL_GATEWAY_HOST, httpPort: e.MSN_TOOL_GATEWAY_HTTP_PORT,
    store: e.MSN_TOOL_STORE, databaseUrl: e.MSN_DATABASE_URL,
    policyAddr: e.MSN_POLICY_ADDR, guardAddr: e.MSN_GUARD_ADDR, policyTimeoutMs: e.MSN_POLICY_TIMEOUT_MS, guardTimeoutMs: e.MSN_GUARD_TIMEOUT_MS,
    egressRules: e.MSN_TOOL_EGRESS_RULES, healthTenant: e.MSN_HEALTH_TENANT, healthIntervalS: e.MSN_TOOL_HEALTH_INTERVAL_S,
    healthFreshnessS: e.MSN_TOOL_HEALTH_FRESHNESS_S, gcIntervalS: e.MSN_TOOL_GC_INTERVAL_S, maxResponseBytes: e.MSN_TOOL_MAX_RESPONSE_BYTES,
    governor: { globalConcurrency: e.MSN_TOOL_GOV_GLOBAL_CONCURRENCY, resourceConcurrency: e.MSN_TOOL_GOV_RESOURCE_CONCURRENCY, maxWaitMs: e.MSN_TOOL_GOV_MAX_WAIT_MS },
    policyTokenMaxAgeS: e.MSN_POLICY_TOKEN_MAX_AGE_S, mcpServers, logLevel: e.MSN_LOG_LEVEL,
  };
  if (e.MSN_REDIS_ENABLED) cfg.redisUrl = e.MSN_REDIS_URL;
  if (e.MSN_GITHUB_APP_ID && pem) {
    cfg.github = { appId: e.MSN_GITHUB_APP_ID, privateKeyPem: pem, apiBase: e.MSN_GITHUB_API_URL, ghCli: e.MSN_GH_CLI_ENABLED, ghPath: e.MSN_GH_CLI_PATH };
    if (e.MSN_GITHUB_INSTALLATION_ID) cfg.github.installationId = e.MSN_GITHUB_INSTALLATION_ID;
  }
  if (e.MSN_JIRA_BASE_URL) {
    cfg.jira = { baseUrl: e.MSN_JIRA_BASE_URL };
    if (e.MSN_JIRA_EMAIL) cfg.jira.email = e.MSN_JIRA_EMAIL;
    if (e.MSN_JIRA_API_TOKEN) cfg.jira.apiToken = e.MSN_JIRA_API_TOKEN;
    if (e.MSN_JIRA_BEARER_TOKEN) cfg.jira.bearerToken = e.MSN_JIRA_BEARER_TOKEN;
  }
  if (e.MSN_HARNESS_SANDBOX_URL) cfg.harnessSandboxUrl = e.MSN_HARNESS_SANDBOX_URL;
  return cfg;
}
