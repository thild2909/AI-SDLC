/**
 * Readiness: configuration is valid (incl. dev auth refused in prod) and the platform API answers `/healthz`.
 * The AI service is optional (memory admin degrades to "not connected") and only reported.
 */
import { envError, readEnv } from '@/lib/env';

export const dynamic = 'force-dynamic';

async function probe(url: string, timeoutMs = 1500): Promise<{ ok: boolean; detail: string }> {
  try {
    const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    return { ok: r.ok, detail: `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

export async function GET() {
  const cfg = envError();
  if (cfg) return Response.json({ status: 'not_ready', checks: { config: { ok: false, detail: cfg } } }, { status: 503, headers: { 'cache-control': 'no-store' } });
  const env = readEnv();
  const [platform, ai] = await Promise.all([probe(`${env.MSN_PLATFORM_URL}/healthz`), env.MSN_AI_URL ? probe(`${env.MSN_AI_URL}/healthz`) : Promise.resolve({ ok: false, detail: 'not configured' })]);
  const ready = platform.ok;
  return Response.json(
    { status: ready ? 'ready' : 'not_ready', checks: { config: { ok: true }, platform, ai: { ...ai, required: false } } },
    { status: ready ? 200 : 503, headers: { 'cache-control': 'no-store' } },
  );
}
