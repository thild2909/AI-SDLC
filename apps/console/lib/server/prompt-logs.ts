/**
 * Model gateway prompt/completion log admin client (server-only). The gateway admin API accepts service tokens only
 * (`x-msn-tenant-id` names the tenant), so the console server calls it with its own service token
 * (MSN_MODEL_GATEWAY_URL + MSN_MODEL_GATEWAY_TOKEN, token name `console` in MSN_MODEL_GATEWAY_SERVICE_TOKENS) and is
 * itself the authorization point: every function takes a platform-VERIFIED session and refuses non-admins
 * (`models.promptlogs.read`), with the tenant taken from that session — never from the request.
 *
 * Routes (model gateway admin, promptlog.py): GET /admin/prompt-logs (filters task_id, run_id, trace_id, request_id,
 * project_id, since, before, limit), GET /admin/prompt-logs/{id} (opens the sealed entry), GET|PUT
 * /admin/prompt-log/settings. The list/detail base also answers as /admin/prompt-log (singular) while the API settles.
 */
import { can, type Principal } from '../permissions';
import {
  gatewayQueryString, normalizePromptLogDetail, normalizePromptLogPage, normalizePromptLogSettings,
  type PromptLogDetail, type PromptLogFilter, type PromptLogPage, type PromptLogSettings,
} from '../prompt-logs';
import { readEnv } from '../env';

export type GatewayConnection = { state: 'not_configured'; reason: string } | { state: 'configured'; url: string; token: string };
export function gatewayConnection(env: Record<string, string | undefined> = process.env): GatewayConnection {
  const url = env.MSN_MODEL_GATEWAY_URL?.trim().replace(/\/+$/, '');
  const token = env.MSN_MODEL_GATEWAY_TOKEN?.trim();
  if (!url || !token) return { state: 'not_configured', reason: 'MSN_MODEL_GATEWAY_URL and MSN_MODEL_GATEWAY_TOKEN must be set on the console server' };
  return { state: 'configured', url, token };
}

export class GatewayError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface AdminCaller extends Principal { tenant: string | null | undefined; principalId?: string | undefined; subject?: string | undefined }

function assertAdmin(who: AdminCaller | null): string {
  if (!who || !can(who, 'models.promptlogs.read')) throw new GatewayError(403, 'prompt logs need the admin role');
  if (!who.tenant) throw new GatewayError(400, 'the session has no tenant');
  return who.tenant;
}

const LOG_BASES = ['/admin/prompt-logs', '/admin/prompt-log'] as const;

const actorOf = (who: AdminCaller | null) => `user:${who?.principalId ?? who?.subject ?? 'unknown'}`;

/** `x-msn-actor` names the console user in the gateway's admin audit (reads of prompt content are audited). */
async function gw<T>(tenant: string, path: string, init: RequestInit = {}, actor?: string): Promise<T> {
  const c = gatewayConnection();
  if (c.state !== 'configured') throw new GatewayError(503, c.reason);
  const r = await fetch(`${c.url}${path}`, {
    ...init, cache: 'no-store', signal: AbortSignal.timeout(readEnv().MSN_UPSTREAM_TIMEOUT_MS),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${c.token}`, 'x-msn-tenant-id': tenant, ...(actor ? { 'x-msn-actor': actor } : {}), ...(init.headers ?? {}) },
  });
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { error?: { message?: unknown }; detail?: unknown } | null;
    const msg = typeof j?.error?.message === 'string' ? j.error.message : typeof j?.detail === 'string' ? j.detail : `model gateway answered HTTP ${r.status}`;
    throw new GatewayError(r.status, msg);
  }
  return (await r.json()) as T;
}

/** First base path that does not answer 404/405; `null` = this gateway build has no prompt-log API. */
async function firstBase<T>(tenant: string, suffix: string, actor?: string): Promise<T | null> {
  for (const b of LOG_BASES) {
    try { return await gw<T>(tenant, `${b}${suffix}`, {}, actor); } catch (e) {
      if (e instanceof GatewayError && (e.status === 404 || e.status === 405)) continue;
      throw e;
    }
  }
  return null;
}

export const promptLogApi = {
  list: async (who: AdminCaller | null, q: PromptLogFilter): Promise<PromptLogPage | null> => {
    const tenant = assertAdmin(who);
    const limit = Math.max(1, Math.min(q.limit ?? 50, 200));
    const r = await firstBase<unknown>(tenant, gatewayQueryString({ ...q, limit }), actorOf(who));
    return r === null ? null : normalizePromptLogPage(r, limit);
  },
  get: async (who: AdminCaller | null, logId: string): Promise<PromptLogDetail | null> => {
    const tenant = assertAdmin(who);
    const r = await firstBase<unknown>(tenant, `/${encodeURIComponent(logId)}`, actorOf(who));
    return r === null ? null : normalizePromptLogDetail(r);
  },
  settings: async (who: AdminCaller | null): Promise<PromptLogSettings | null> => {
    const tenant = assertAdmin(who);
    try { return normalizePromptLogSettings(await gw<unknown>(tenant, '/admin/prompt-log/settings', {}, actorOf(who))); } catch (e) {
      if (e instanceof GatewayError && (e.status === 404 || e.status === 405)) return null;
      throw e;
    }
  },
  putSettings: async (who: AdminCaller | null, s: { enabled: boolean; sampleRate: number; maxChars: number; retentionDays: number }): Promise<PromptLogSettings | null> => {
    const tenant = assertAdmin(who);
    const actor = actorOf(who);
    return normalizePromptLogSettings(await gw<unknown>(tenant, '/admin/prompt-log/settings', {
      method: 'PUT', body: JSON.stringify({ enabled: s.enabled, sample_rate: s.sampleRate, max_chars: s.maxChars, retention_days: s.retentionDays, actor }),
    }, actor));
  },
};
