import { handle } from '../lib/router.ts';

export interface Call {
  method?: string;
  cookie?: string;
  json?: unknown;
  form?: Record<string, string>;
}

/** Drive the app like a browser would: one web Request in, one web Response out. */
export function call(path: string, { method = 'GET', cookie, json, form }: Call = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  let body: string | undefined;
  if (json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  return handle(new Request(`http://test.local${path}`, { method, headers, body }));
}

/** "name=value" part of a Set-Cookie header, usable as a Cookie header. */
export function cookieFrom(res: Response): string {
  return (res.headers.get('set-cookie') ?? '').split(';')[0];
}
