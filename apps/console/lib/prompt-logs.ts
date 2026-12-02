/**
 * Model gateway prompt/completion log view-models (pure). Source: the gateway's opt-in prompt log
 * (services/intelligence/model-gateway promptlog.py, `llm.prompt_logs`): request messages and completion are stored
 * redacted (secrets + PII), truncated and sealed; the admin API opens one entry at a time. Shapes are normalised
 * defensively (snake_case or camelCase). Logged content is untrusted data: render as text only.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
function pick(o: Obj, camel: string): unknown {
  if (camel in o) return o[camel];
  return o[camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)];
}
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export interface PromptLogMeta {
  logId: string; requestId: string; endpoint: string; requestedModel: string; deployment: string | null; status: string;
  createdAt: string | null; expiresAt: string | null; traceId: string | null; projectId: string | null; taskId: string | null; runId: string | null;
  agentRole: string | null; promptChars: number; completionChars: number; truncated: boolean; redactions: number; stream: boolean;
}

export function normalizePromptLogMeta(raw: unknown): PromptLogMeta | null {
  if (!isObj(raw)) return null;
  const logId = str(pick(raw, 'logId')) ?? str(raw.id);
  if (!logId) return null;
  return {
    logId, requestId: str(pick(raw, 'requestId')) ?? '-', endpoint: str(raw.endpoint) ?? '-', requestedModel: str(pick(raw, 'requestedModel')) ?? '-',
    deployment: str(raw.deployment), status: str(raw.status) ?? '-', createdAt: str(pick(raw, 'createdAt')), expiresAt: str(pick(raw, 'expiresAt')),
    traceId: str(pick(raw, 'traceId')), projectId: str(pick(raw, 'projectId')), taskId: str(pick(raw, 'taskId')), runId: str(pick(raw, 'runId')),
    agentRole: str(pick(raw, 'agentRole')), promptChars: int(pick(raw, 'promptChars')), completionChars: int(pick(raw, 'completionChars')),
    truncated: raw.truncated === true, redactions: int(raw.redactions), stream: raw.stream === true,
  };
}

export interface PromptLogPage { items: PromptLogMeta[]; nextBefore: string | null }
/** List answer: `{items, next?}` or a bare array. The cursor is the `created_at` of the last row (gateway `before`). */
export function normalizePromptLogPage(raw: unknown, limit: number): PromptLogPage {
  const rows = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.items) ? raw.items : [];
  const items = rows.map(normalizePromptLogMeta).filter((x): x is PromptLogMeta => x !== null);
  const explicit = isObj(raw) ? str(pick(raw, 'nextBefore')) ?? str(raw.next) ?? str(pick(raw, 'nextCursor')) : null;
  return { items, nextBefore: explicit ?? (items.length >= limit ? items[items.length - 1]!.createdAt : null) };
}

export interface PromptMessage { role: string; text: string; omitted: string[] }
/** Flattens chat/messages content (string, or blocks with `text`; omitted binary/thinking blocks become markers). */
export function messageText(content: unknown): { text: string; omitted: string[] } {
  if (typeof content === 'string') return { text: content, omitted: [] };
  if (!Array.isArray(content)) return { text: content === undefined || content === null ? '' : JSON.stringify(content), omitted: [] };
  const parts: string[] = []; const omitted: string[] = [];
  for (const b of content) {
    if (typeof b === 'string') { parts.push(b); continue; }
    if (!isObj(b)) continue;
    if (b.omitted === true) { omitted.push(String(b.type ?? 'block')); continue; }
    if (typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'tool_use' || b.type === 'tool_result') parts.push(`[${String(b.type)}] ${JSON.stringify(b.input ?? b.content ?? {})}`);
    else parts.push(JSON.stringify(b));
  }
  return { text: parts.join('\n'), omitted };
}

export interface PromptLogDetail { meta: PromptLogMeta; system: string | null; messages: PromptMessage[]; completion: string | null }
/** Detail answer: meta fields + `{request: {messages, system?}, completion}` (top level or under `content`). */
export function normalizePromptLogDetail(raw: unknown): PromptLogDetail | null {
  const meta = normalizePromptLogMeta(isObj(raw) && isObj(raw.meta) ? { ...raw.meta, ...raw } : raw);
  if (!meta || !isObj(raw)) return null;
  const body = isObj(raw.content) ? raw.content : raw;
  const req = isObj(body.request) ? body.request : {};
  const sys = req.system === undefined || req.system === null ? null : messageText(req.system).text;
  const messages = (Array.isArray(req.messages) ? req.messages : []).filter(isObj).map((m) => {
    const t = messageText(m.content);
    return { role: str(m.role) ?? 'unknown', text: t.text, omitted: t.omitted };
  });
  return { meta, system: sys, messages, completion: typeof body.completion === 'string' ? body.completion : null };
}

export interface PromptLogSettings {
  enabled: boolean; active: boolean; sampleRate: number | null; maxChars: number | null; retentionDays: number | null;
  source: string | null; blockedReason: string | null; updatedBy: string | null; updatedAt: string | null;
}
export function normalizePromptLogSettings(raw: unknown): PromptLogSettings | null {
  if (!isObj(raw)) return null;
  const o = isObj(raw.settings) ? raw.settings : raw;
  return {
    enabled: o.enabled === true, active: o.active === true, sampleRate: num(pick(o, 'sampleRate')), maxChars: num(pick(o, 'maxChars')),
    retentionDays: num(pick(o, 'retentionDays')), source: str(o.source), blockedReason: str(pick(o, 'blockedReason')),
    updatedBy: str(pick(o, 'updatedBy')), updatedAt: str(pick(o, 'updatedAt')),
  };
}

/** Filters the list page passes through (gateway PromptLogQuery). Empty / malformed values are dropped. */
export const PROMPT_LOG_FILTERS = ['taskId', 'runId', 'traceId', 'requestId', 'projectId'] as const;
export type PromptLogFilter = Partial<Record<(typeof PROMPT_LOG_FILTERS)[number], string>> & { before?: string; limit?: number };
const ID_RE = /^[A-Za-z0-9_.:@-]{1,200}$/;
export function promptLogQuery(sp: Record<string, string | undefined>): PromptLogFilter {
  const q: PromptLogFilter = {};
  for (const k of PROMPT_LOG_FILTERS) { const v = sp[k]?.trim(); if (v && ID_RE.test(v)) q[k] = v; }
  const before = sp.before?.trim();
  if (before && !Number.isNaN(Date.parse(before))) q.before = before;
  return q;
}
/** snake_case query string for the gateway admin API. */
export function gatewayQueryString(q: PromptLogFilter): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}
