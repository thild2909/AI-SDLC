/**
 * End-to-end helpers: there is no browser in this repo, so e2e tests drive the whole app (router → pages / route
 * handlers → node:sqlite) through web Requests, carrying cookies between "page loads" like a browser would.
 */
import { handle } from '../lib/router.ts';
import { createSession } from '../lib/auth/session.ts';

export class Browser {
  cookies = new Map<string, string>();

  get cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async fetch(path: string, init: { method?: string; json?: unknown } = {}): Promise<Response> {
    const headers: Record<string, string> = {};
    if (this.cookies.size) headers.cookie = this.cookieHeader;
    if (init.json !== undefined) headers['content-type'] = 'application/json';
    const res = await handle(new Request(`http://e2e.local${path}`, {
      method: init.method ?? 'GET', headers, body: init.json === undefined ? undefined : JSON.stringify(init.json),
    }));
    const set = res.headers.get('set-cookie');
    if (set) {
      const [pair] = set.split(';');
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }

  /** Sign in as a seeded user (u_alice, u_bob). */
  signIn(userId: string): this {
    this.cookies.set('sid', createSession(userId));
    return this;
  }
}
