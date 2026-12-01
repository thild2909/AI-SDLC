/** Jira Cloud connector (REST v3): issue get / search (JQL) / comment / transition. */
import { GatewayError } from '../core/errors.js';
import { fingerprintHash } from '../core/health.js';
import type { BackendInvocationContext, ToolBackend } from '../core/types.js';
import { need, str, type HttpClient } from './http.js';

export interface JiraConfig {
  baseUrl: string;
  /** Basic auth (email + API token) or a bearer token (OAuth / PAT on DC). */
  email?: string;
  apiToken?: string;
  bearerToken?: string;
}

const KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
const issueKey = (args: Record<string, unknown>) => {
  const k = need(args, 'key');
  if (!KEY_RE.test(k)) throw new GatewayError('BAD_INPUT', `invalid issue key '${k}'`);
  return k;
};

/** Plain text → Atlassian Document Format (one paragraph per line). */
export const toAdf = (text: string) => ({
  type: 'doc', version: 1,
  content: text.split('\n').map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })),
});

/** ADF → plain text (best effort). */
export function adfText(node: unknown): string {
  if (!node || typeof node !== 'object') return typeof node === 'string' ? node : '';
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (n.type === 'text') return n.text ?? '';
  const inner = (n.content ?? []).map(adfText).join(n.type === 'doc' ? '\n' : '');
  return n.type === 'paragraph' || n.type === 'heading' ? inner : inner;
}

interface JiraIssue { id: string; key: string; fields: Record<string, unknown> }
const issueItem = (i: JiraIssue) => {
  const f = i.fields ?? {};
  const name = (o: unknown) => (o && typeof o === 'object' ? ((o as { name?: string; displayName?: string }).name ?? (o as { displayName?: string }).displayName) : undefined);
  return {
    key: i.key, id: i.id, summary: f['summary'], status: name(f['status']), type: name(f['issuetype']), priority: name(f['priority']),
    assignee: name(f['assignee']), labels: f['labels'] ?? [], updated: f['updated'],
    description: typeof f['description'] === 'string' ? f['description'] : adfText(f['description']),
  };
};

export class JiraBackend implements ToolBackend {
  readonly id = 'jira';
  private readonly base: string;
  constructor(private readonly cfg: JiraConfig, private readonly http: HttpClient) {
    this.base = cfg.baseUrl.replace(/\/+$/, '');
  }

  private headers(): Record<string, string> {
    if (this.cfg.bearerToken) return { authorization: `Bearer ${this.cfg.bearerToken}` };
    if (this.cfg.email && this.cfg.apiToken) return { authorization: `Basic ${Buffer.from(`${this.cfg.email}:${this.cfg.apiToken}`).toString('base64')}` };
    return {};
  }
  private call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal) {
    return this.http.json<T>(`${this.base}${path}`, { method, headers: this.headers(), ...(body !== undefined ? { body } : {}), ...(signal ? { signal } : {}) },
      (res, text) => (res.status === 401 ? new GatewayError('NEED_LOGIN', `Jira credentials rejected: ${text.slice(0, 200)}`) : undefined));
  }

  async invoke(args: Record<string, unknown>, ctx: BackendInvocationContext): Promise<unknown[]> {
    const s = ctx.signal;
    switch (ctx.toolId) {
      case 'jira.issue_get': {
        const i = await this.call<JiraIssue>('GET', `/rest/api/3/issue/${issueKey(args)}?fields=summary,status,issuetype,priority,assignee,labels,updated,description`, undefined, s);
        return [issueItem(i)];
      }
      case 'jira.issue_search': {
        const r = await this.call<{ issues: JiraIssue[] }>('POST', '/rest/api/3/search/jql', {
          jql: need(args, 'jql'), maxResults: Math.min(Number(args['limit'] ?? 20) || 20, 100),
          fields: ['summary', 'status', 'issuetype', 'priority', 'assignee', 'labels', 'updated'],
        }, s);
        return (r?.issues ?? []).map(issueItem);
      }
      case 'jira.issue_comment': {
        const key = issueKey(args);
        const r = await this.call<{ id: string; self: string }>('POST', `/rest/api/3/issue/${key}/comment`, { body: toAdf(need(args, 'body')) }, s);
        return [{ key, comment_id: r.id, url: r.self }];
      }
      case 'jira.issue_transition': {
        const key = issueKey(args);
        const wanted = str(args['transition']) ?? '';
        const list = await this.call<{ transitions: { id: string; name: string; to?: { name: string } }[] }>('GET', `/rest/api/3/issue/${key}/transitions`, undefined, s);
        const t = (list?.transitions ?? []).find((x) => x.id === wanted || x.name.toLowerCase() === wanted.toLowerCase() || x.to?.name.toLowerCase() === wanted.toLowerCase());
        if (!t) throw new GatewayError('BAD_INPUT', `transition '${wanted}' not available for ${key}; available: ${(list?.transitions ?? []).map((x) => x.name).join(', ')}`);
        const body: Record<string, unknown> = { transition: { id: t.id } };
        if (str(args['comment'])) body['update'] = { comment: [{ add: { body: toAdf(String(args['comment'])) } }] };
        await this.call('POST', `/rest/api/3/issue/${key}/transitions`, body, s);
        return [{ key, transition_id: t.id, transition: t.name, to: t.to?.name ?? t.name }];
      }
      default:
        throw new GatewayError('BAD_INPUT', `backend jira does not implement ${ctx.toolId}`);
    }
  }

  async liveTest(): Promise<unknown[]> {
    const me = await this.call<{ accountId?: string; displayName?: string }>('GET', '/rest/api/3/myself');
    return me ? [{ accountId: me.accountId, displayName: me.displayName }] : [];
  }
  fingerprint(): string { return `jira@${fingerprintHash(this.base, this.cfg.email ?? 'bearer', 1)}`; }
}
