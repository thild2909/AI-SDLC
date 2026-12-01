/**
 * Web fetch connector. Every URL (and every redirect hop) is egress-checked by the guard; content is untrusted
 * (carries_target_content) and passes the content-sufficiency check (login walls / captcha ≠ success).
 * No cookies, no personal credentials, no stealth (Agent Reach AR10: avoid).
 */
import { GatewayError } from '../core/errors.js';
import { fingerprintHash } from '../core/health.js';
import { loginWallCheck } from '../core/output.js';
import type { BackendInvocationContext, ToolBackend } from '../core/types.js';
import { need, statusToCode, type HttpClient } from './http.js';

export interface WebFetchOptions { maxBytes?: number; maxRedirects?: number }

/** Minimal HTML → text: drop scripts/styles/comments, keep title, collapse whitespace. */
export function htmlToText(html: string): { title?: string; text: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim();
  const text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t\f\v]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
  return title ? { title, text } : { text };
}

export class WebFetchBackend implements ToolBackend {
  readonly id = 'web_fetch';
  private readonly maxBytes: number;
  private readonly maxRedirects: number;
  constructor(private readonly http: HttpClient, opts: WebFetchOptions = {}) {
    this.maxBytes = opts.maxBytes ?? 2_000_000;
    this.maxRedirects = opts.maxRedirects ?? 3;
  }

  async invoke(args: Record<string, unknown>, ctx: BackendInvocationContext): Promise<unknown[]> {
    let url = need(args, 'url');
    if (!/^https?:\/\//i.test(url)) throw new GatewayError('BAD_INPUT', 'only http(s) URLs are allowed');
    let res: Response | undefined;
    for (let hop = 0; ; hop++) {
      // egress check on EVERY hop: a redirect must not escape the allowlist
      res = await this.http.request(url, { method: 'GET', redirect: 'manual', signal: ctx.signal, headers: { accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5' } });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        if (hop >= this.maxRedirects) throw new GatewayError('UPSTREAM_BROKEN', `too many redirects from ${url}`);
        url = new URL(res.headers.get('location')!, url).toString();
        continue;
      }
      break;
    }
    if (!res.ok) throw new GatewayError(statusToCode(res.status, { apiSemantics: false }), `GET ${new URL(url).host} → HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const truncated = buf.length > this.maxBytes;
    const raw = buf.subarray(0, this.maxBytes).toString('utf8');
    const ctype = res.headers.get('content-type') ?? '';
    const page = /html/i.test(ctype) ? htmlToText(raw) : { text: raw };
    if (!page.text.trim()) return []; // empty page: insufficient content (the gateway reports it as an empty success)
    const item: Record<string, unknown> = { url, status: res.status, content_type: ctype, text: page.text, truncated };
    if ('title' in page && page.title) item['title'] = page.title;
    // content sufficiency on the extracted text (login wall / captcha) — classified, final, no fallback
    const suff = loginWallCheck([page.text], { tool: undefined as never, backendId: this.id });
    if (!suff.ok) throw new GatewayError(suff.code, `insufficient content from ${new URL(url).host}: ${suff.reason}`);
    return [item];
  }

  /** Cooldowns are per target host: one blocked site does not pause fetching from others. */
  breakerScope(args: Record<string, unknown>): string | undefined {
    try { return new URL(String(args['url'])).host.toLowerCase(); } catch { return undefined; }
  }

  fingerprint(): string { return `web_fetch@${fingerprintHash(this.maxBytes, this.maxRedirects, 1)}`; }
}
