/**
 * Environment for the Claude Code process the Agent SDK spawns, per assistant provider (pure; server-only use).
 *
 * - anthropic: the console's own environment (ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN, optional ANTHROPIC_BASE_URL).
 * - deepseek, key resolution in order:
 *     1. DEEPSEEK_API_KEY on the console server → DeepSeek's Anthropic endpoint directly;
 *     2. otherwise the MSN model gateway (MSN_MODEL_GATEWAY_URL + MSN_MODEL_GATEWAY_TOKEN), which uses the tenant's
 *        DeepSeek key stored under Settings → AI providers (write-only, envelope-encrypted; it never leaves the gateway)
 *        and calls DeepSeek's Anthropic endpoint natively — plus gateway redaction, budgets and metering.
 *   Either way Claude Code is configured as DeepSeek documents it
 *   (https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code/): ANTHROPIC_BASE_URL +
 *   ANTHROPIC_AUTH_TOKEN, and every model slot (main, opus/sonnet/haiku aliases, subagents) pinned to DeepSeek models
 *   so Claude Code never asks for a `claude-*` model. The key comes from DEEPSEEK_API_KEY on the console server.
 */
import { ASSISTANT_PROVIDER_SPECS, effortFor, type AssistantSettings } from '../settings-assistant';

export type Env = Record<string, string | undefined>;
export type Backend =
  | { ok: true; env: Env; model: string; effort: AssistantSettings['effort']; refusalFallback: boolean; endpoint: string;
      /** How the key is supplied: own env key, the MSN model gateway (stored tenant key), or the console environment. */
      via: 'env' | 'gateway'; headers: Record<string, string> }
  | { ok: false; code: 'NOT_CONFIGURED'; message: string };

/** Variables that would route Claude Code elsewhere or override the credential. */
const ROUTING_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_PROFILE'];

/** Any of these lets Claude Code authenticate to Claude (key, bearer / OAuth token, or a cloud provider route). */
const ANTHROPIC_CREDENTIAL_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];

/** MSN model gateway reachable from the console server (service token named `console` in MSN_MODEL_GATEWAY_SERVICE_TOKENS). */
export const gatewayConfigured = (env: Env) => !!(env.MSN_MODEL_GATEWAY_URL?.trim() && env.MSN_MODEL_GATEWAY_TOKEN?.trim());

export function assistantBackend(settings: Pick<AssistantSettings, 'provider' | 'model' | 'effort' | 'refusalFallback'>, env: Env, tenant: string | null = null): Backend {
  const spec = ASSISTANT_PROVIDER_SPECS[settings.provider];
  // Interactive chat: a few retries, not Claude Code's long default budget (the user is waiting on the answer).
  const base: Env = { ...env, CLAUDE_AGENT_SDK_CLIENT_APP: 'msn-console/0.1.0', CLAUDE_CODE_MAX_RETRIES: env.CLAUDE_CODE_MAX_RETRIES ?? '3' };
  if (settings.provider === 'anthropic') {
    // Without any Claude credential the spawned Claude Code fails with a bare `authentication_failed`: say what to fix
    if (!ANTHROPIC_CREDENTIAL_VARS.some((k) => env[k]?.trim())) {
      return { ok: false, code: 'NOT_CONFIGURED', message: `Claude (Anthropic) is selected for the Workspace assistant but this console server has no Anthropic credential (${ANTHROPIC_CREDENTIAL_VARS.slice(0, 3).join(' / ')}). Select DeepSeek under Settings → Assistant (it uses the key stored under Settings → AI providers), or set ANTHROPIC_API_KEY on the console server.` };
    }
    return { ok: true, env: base, model: settings.model, effort: settings.effort, refusalFallback: settings.refusalFallback, endpoint: env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com', via: 'env', headers: {} };
  }
  const key = env[spec.keyEnv]?.trim();
  const useGateway = !key && gatewayConfigured(env) && !!tenant;
  if (!key && !useGateway) {
    return { ok: false, code: 'NOT_CONFIGURED', message: `${spec.label} is selected for the Workspace assistant but no key is available: store it under Settings → AI providers (used through the MSN model gateway; the console needs MSN_MODEL_GATEWAY_URL and MSN_MODEL_GATEWAY_TOKEN) or set ${spec.keyEnv} on the console server.` };
  }
  const endpoint = useGateway ? env.MSN_MODEL_GATEWAY_URL!.trim().replace(/\/+$/, '') : (env[spec.baseEnv]?.trim() || spec.defaultBase!).replace(/\/+$/, '');
  const headers: Record<string, string> = useGateway ? { 'x-msn-tenant-id': tenant! } : {};
  for (const k of ROUTING_VARS) delete base[k];
  const small = spec.models[0]!.id;
  Object.assign(base, {
    ANTHROPIC_BASE_URL: endpoint,
    ANTHROPIC_AUTH_TOKEN: useGateway ? env.MSN_MODEL_GATEWAY_TOKEN!.trim() : key,
    // Gateway: the tenant selects the stored DeepSeek credential (and the tenant's redaction / budget policy).
    ...(useGateway ? { ANTHROPIC_CUSTOM_HEADERS: Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\n') } : {}),
    ANTHROPIC_MODEL: settings.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: settings.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: settings.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: small,
    CLAUDE_CODE_SUBAGENT_MODEL: small,
    // No telemetry / update checks / other calls to Anthropic services from a DeepSeek-backed process.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  });
  return { ok: true, env: base, model: settings.model, effort: effortFor(settings.provider, settings.effort), refusalFallback: false, endpoint, via: useGateway ? 'gateway' : 'env', headers };
}
