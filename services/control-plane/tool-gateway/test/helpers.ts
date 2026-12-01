import { generateKeyPairSync } from 'node:crypto';
import pino from 'pino';
import { loadConfig, type GatewayConfig } from '../src/config.js';
import type { EgressChecker, PolicyEnforcer, SecretScanner } from '../src/core/ports.js';
import { localScanner } from '../src/core/ports.js';
import { buildRuntime, type RuntimeOverrides } from '../src/runtime.js';

export const keys = (() => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    publicKey,
  };
})();

export const allowPolicy: PolicyEnforcer = { evaluate: async () => ({ verdict: 'allow', reason: 'test', decisionId: 'pd_allow' }) };
export const allowEgress: EgressChecker = { check: async () => ({ allowed: true, reason: 'test' }) };
export const scanner: SecretScanner = localScanner;
export const silent = pino({ level: 'silent' });

export function testConfig(env: Record<string, string> = {}): GatewayConfig {
  return loadConfig({
    MSN_TOOL_STORE: 'memory', MSN_REDIS_ENABLED: 'false', MSN_TOOL_HEALTH_INTERVAL_S: '0', MSN_TOOL_GC_INTERVAL_S: '0',
    MSN_TOOL_GATEWAY_PORT: '0', MSN_TOOL_GATEWAY_HOST: '127.0.0.1', MSN_LOG_LEVEL: 'silent',
    ...env,
  });
}

export function githubEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { MSN_GITHUB_APP_ID: '123456', MSN_GITHUB_APP_PRIVATE_KEY: keys.privatePem.replace(/\n/g, '\\n'), MSN_GITHUB_API_URL: 'https://api.github.test', ...extra };
}

export function runtime(env: Record<string, string>, o: RuntimeOverrides = {}) {
  return buildRuntime(testConfig(env), { policy: allowPolicy, scanner, egress: allowEgress, logger: silent, ...o });
}

export const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
