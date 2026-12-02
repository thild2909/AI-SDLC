/** Prompt log view-models + the console-side admin gate of the gateway prompt-log client. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canAccessRoute } from '../lib/permissions';
import { gatewayQueryString, messageText, normalizePromptLogDetail, normalizePromptLogPage, normalizePromptLogSettings, promptLogQuery } from '../lib/prompt-logs';
import { promptLogApi } from '../lib/server/prompt-logs';

const meta = (id: string, at: string) => ({ log_id: id, tenant_id: 't', request_id: `req-${id}`, endpoint: 'chat', requested_model: 'smart', status: 'ok', created_at: at, expires_at: '2027-01-01T00:00:00Z',
  task_id: 'task-1', agent_role: 'developer', prompt_chars: 1200, completion_chars: 300, truncated: true, redactions: 2, stream: false });

describe('prompt log view-models', () => {
  it('normalises the list and derives the `before` cursor from the last row when the page is full', () => {
    const p = normalizePromptLogPage({ items: [meta('a', '2026-01-02T00:00:00Z'), meta('b', '2026-01-01T00:00:00Z'), { nope: true }] }, 2);
    expect(p.items.map((x) => x.logId)).toEqual(['a', 'b']);
    expect(p.items[0]).toMatchObject({ requestId: 'req-a', promptChars: 1200, truncated: true, redactions: 2, agentRole: 'developer' });
    expect(p.nextBefore).toBe('2026-01-01T00:00:00Z');
    expect(normalizePromptLogPage([meta('a', 'x')], 50).nextBefore).toBeNull();
  });

  it('flattens content blocks and keeps omitted-block markers', () => {
    expect(messageText('hi')).toEqual({ text: 'hi', omitted: [] });
    expect(messageText([{ type: 'text', text: 'a' }, { type: 'image', omitted: true }, { type: 'thinking', omitted: true }, { type: 'text', text: 'b' }]))
      .toEqual({ text: 'a\nb', omitted: ['image', 'thinking'] });
  });

  it('reads a detail entry (meta + request + completion)', () => {
    const d = normalizePromptLogDetail({ ...meta('a', 'x'), request: { system: 'be brief', messages: [{ role: 'user', content: 'hello [REDACTED:email]' }] }, completion: 'ok' })!;
    expect(d.system).toBe('be brief');
    expect(d.messages).toEqual([{ role: 'user', text: 'hello [REDACTED:email]', omitted: [] }]);
    expect(d.completion).toBe('ok');
    expect(normalizePromptLogDetail({ meta: meta('b', 'x'), content: { request: { messages: [] }, completion: null } })!.meta.logId).toBe('b');
  });

  it('reads settings (snake_case) and keeps the ZDR block reason', () => {
    expect(normalizePromptLogSettings({ enabled: true, active: false, sample_rate: 0.5, max_chars: 20000, retention_days: 7, source: 'admin', blocked_reason: 'zdr_required' }))
      .toMatchObject({ enabled: true, active: false, sampleRate: 0.5, blockedReason: 'zdr_required' });
  });

  it('accepts only well-formed filters and sends them snake_case', () => {
    const q = promptLogQuery({ taskId: 'task-1', runId: 'bad id with spaces', before: 'not-a-date', traceId: '' });
    expect(q).toEqual({ taskId: 'task-1' });
    expect(gatewayQueryString({ ...q, before: '2026-01-01T00:00:00Z', limit: 50 })).toBe('?task_id=task-1&before=2026-01-01T00%3A00%3A00Z&limit=50');
  });
});

describe('prompt log access', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  it('the page is admin-only', () => {
    expect(canAccessRoute({ roles: ['lead'] }, '/context-models/prompt-logs')).toBe(false);
    expect(canAccessRoute({ roles: ['admin'] }, '/context-models/prompt-logs')).toBe(true);
    expect(canAccessRoute({ roles: ['lead'] }, '/context-models')).toBe(true);
    expect(canAccessRoute({ roles: ['member'] }, '/learning/loop-c')).toBe(false);
    expect(canAccessRoute({ roles: ['member'] }, '/learning')).toBe(true);
  });

  it('refuses non-admins before calling the gateway, and sends the session tenant with the service token', async () => {
    vi.stubEnv('MSN_MODEL_GATEWAY_URL', 'http://gw.test');
    vi.stubEnv('MSN_MODEL_GATEWAY_TOKEN', 'svc-token');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(promptLogApi.list({ roles: ['lead'], tenant: 't1' }, {})).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).not.toHaveBeenCalled();
    const page = await promptLogApi.list({ roles: ['admin'], tenant: 't1' }, { taskId: 'task-1' });
    expect(page).toEqual({ items: [], nextBefore: null });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://gw.test/admin/prompt-logs?task_id=task-1&limit=50');
    expect(init.headers).toMatchObject({ authorization: 'Bearer svc-token', 'x-msn-tenant-id': 't1' });
  });

  it('falls back to the singular base and reports a missing API as null', async () => {
    vi.stubEnv('MSN_MODEL_GATEWAY_URL', 'http://gw.test');
    vi.stubEnv('MSN_MODEL_GATEWAY_TOKEN', 'svc-token');
    const fetchMock = vi.fn(async () => new Response('{"detail":"Not Found"}', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await promptLogApi.list({ roles: ['admin'], tenant: 't1' }, {})).toBeNull();
    expect(fetchMock.mock.calls.map((c) => String((c as unknown[])[0]))).toEqual(['http://gw.test/admin/prompt-logs?limit=50', 'http://gw.test/admin/prompt-log?limit=50']);
  });
});
