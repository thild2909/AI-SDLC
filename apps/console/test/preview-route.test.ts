import { describe, expect, it } from 'vitest';
import { forwardToPreview, isPreviewPath, previewOfReferer, stripConsoleCookies } from '../lib/preview-route';

describe('live previews on the console host (/project/<slug>/)', () => {
  it('recognises preview paths and same-origin preview referers', () => {
    expect(isPreviewPath('/project/foodlink/')).toBe(true);
    expect(isPreviewPath('/projects')).toBe(false);
    expect(previewOfReferer('https://sdlc.example.dev/project/foodlink/menu', 'sdlc.example.dev')).toBe('foodlink');
    expect(previewOfReferer('https://evil.example/project/foodlink/', 'sdlc.example.dev')).toBeNull();
    expect(previewOfReferer('https://sdlc.example.dev/workspace', 'sdlc.example.dev')).toBeNull();
  });
  it('never forwards console cookies', () => {
    expect(stripConsoleCookies('msn_session=S; __msn_pv_foodlink=T; theme=dark')).toBe('__msn_pv_foodlink=T; theme=dark');
  });
  it('forwards method, path and body; returns status, every Set-Cookie and redirects as is', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const h = new Headers({ location: '/project/foodlink/home', 'content-type': 'text/html' });
      h.append('set-cookie', 'a=1; Path=/'); h.append('set-cookie', 'b=2; Path=/');
      return new Response(null, { status: 302, headers: h });
    }) as unknown as typeof fetch;
    const req = new Request('https://sdlc.example.dev/project/foodlink/login', { method: 'POST', body: 'u=1', headers: { cookie: 'msn_session=S; x=1', host: 'sdlc.example.dev', 'content-type': 'application/x-www-form-urlencoded' } });
    const r = await forwardToPreview(req, '/project/foodlink/login?next=%2F', 'http://preview-runner:8472/', fake);
    expect(calls[0]!.url).toBe('http://preview-runner:8472/project/foodlink/login?next=%2F');
    expect(calls[0]!.init.method).toBe('POST');
    const sent = calls[0]!.init.headers as Headers;
    expect(sent.get('cookie')).toBe('x=1');
    expect(sent.get('x-forwarded-host')).toBe('sdlc.example.dev');
    expect(calls[0]!.init.redirect).toBe('manual');
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('/project/foodlink/home');
    expect(r.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
    expect((await forwardToPreview(req, '/workspace', 'http://x', fake)).status).toBe(400);
    expect((await forwardToPreview(req, '/project/a/', undefined, fake)).status).toBe(404);
  });
});
