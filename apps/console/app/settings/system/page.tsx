import { CheckCircle2, CircleDashed, XCircle } from 'lucide-react';
import { Notice } from '@/components/ui';
import { authMode } from '@/lib/auth';
import { envError, readEnv } from '@/lib/env';
import { getSession } from '@/lib/server/session';
import { probe, type Probe } from '@/lib/server/settings-status';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'System & connections · Settings' };

/** Read-only: these come from the console server's environment and need a restart to change. Secrets are never shown. */
export default async function SystemSettingsPage() {
  const err = envError();
  const env = err ? null : readEnv();
  const session = await getSession();
  const probes = await Promise.all([
    probe('Platform API', env?.MSN_PLATFORM_URL),
    probe('AI service (HTTP)', env?.MSN_AI_URL),
    probe('Console (this server)', 'http://127.0.0.1:' + (process.env.PORT ?? '3000'), '/api/healthz'),
  ]);
  const set = (v: string | undefined) => (v ? 'set' : 'not set');
  const rows: [string, string, string][] = [
    ['MSN_ENV', env?.MSN_ENV ?? '-', 'Deployment environment (local / dev / test / staging / prod).'],
    ['MSN_PLATFORM_URL', env?.MSN_PLATFORM_URL ?? '-', 'Platform API base; tRPC is served at /trpc.'],
    ['MSN_AI_URL', env?.MSN_AI_URL ?? 'not set', 'AI service HTTP base (memory admin).'],
    ['MSN_CONSOLE_AUTH_MODE', authMode(process.env), 'dev (static dev token) or oidc (single sign-on).'],
    ['MSN_OIDC_ISSUER', env?.MSN_OIDC_ISSUER ?? 'not set', 'Identity provider for OIDC sign-in.'],
    ['MSN_UPSTREAM_TIMEOUT_MS', String(env?.MSN_UPSTREAM_TIMEOUT_MS ?? '-'), 'Timeout for platform / AI calls.'],
    ['MSN_DEV_TOKEN', set(process.env.MSN_DEV_TOKEN), 'Dev-mode platform token (never used in prod). Value hidden.'],
    ['ANTHROPIC_API_KEY', set(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN), 'Claude credential of the Workspace assistant. Value hidden.'],
    ['ANTHROPIC_BASE_URL', process.env.ANTHROPIC_BASE_URL ? 'custom endpoint' : 'Anthropic API (default)', 'Point the assistant at the model gateway instead of api.anthropic.com.'],
    ['DEEPSEEK_API_KEY', set(process.env.DEEPSEEK_API_KEY), 'DeepSeek credential, used when the Workspace assistant provider is DeepSeek. Value hidden.'],
    ['DEEPSEEK_ANTHROPIC_BASE_URL', process.env.DEEPSEEK_ANTHROPIC_BASE_URL ? 'custom endpoint' : 'https://api.deepseek.com/anthropic (default)', 'DeepSeek Anthropic-compatible endpoint for the assistant.'],
    ['MSN_CONSOLE_SETTINGS_FILE', process.env.MSN_CONSOLE_SETTINGS_FILE ? 'custom path' : 'default (.data/console-settings.json)', 'Where console settings are stored.'],
  ];
  return (
    <div className="space-y-6">
      {err ? <Notice tone="bad"><strong>Invalid console environment:</strong> {err}</Notice> : null}
      <section className="panel p-5" aria-labelledby="h-health">
        <h2 id="h-health" className="mb-3">Live connections</h2>
        <ul className="grid gap-3 sm:grid-cols-3">{probes.map((p) => <ProbeTile key={p.name} p={p} />)}</ul>
      </section>
      <section className="panel p-5" aria-labelledby="h-env">
        <h2 id="h-env">Console server configuration</h2>
        <p className="muted mb-3 text-xs">Read-only. Change these as environment variables, then restart the console. Secrets are hidden.</p>
        <div className="overflow-x-auto" role="region" aria-label="Environment" tabIndex={0}>
          <table className="tbl">
            <thead><tr><th scope="col">Variable</th><th scope="col">Current</th><th scope="col">Purpose</th></tr></thead>
            <tbody>{rows.map(([k, v, d]) => <tr key={k}><td className="mono">{k}</td><td className="mono break-all">{v}</td><td className="muted">{d}</td></tr>)}</tbody>
          </table>
        </div>
      </section>
      <section className="panel p-5 text-sm" aria-labelledby="h-you">
        <h2 id="h-you" className="mb-2">Your session</h2>
        <p>{session ? <>Signed in as <strong>{session.subject}</strong> ({session.mode}) · tenant {session.tenant ?? '-'} · roles {session.roles.join(', ') || '-'}</> : 'Not signed in'}</p>
      </section>
    </div>
  );
}

function ProbeTile({ p }: { p: Probe }) {
  const Icon = p.ok === null ? CircleDashed : p.ok ? CheckCircle2 : XCircle;
  const tone = p.ok === null ? 'text-zinc-400' : p.ok ? 'text-emerald-600' : 'text-red-600';
  return (
    <li className="rounded-xl border border-line p-3 dark:border-line-dark">
      <p className="flex items-center gap-1.5 text-sm font-medium"><Icon className={`size-4 ${tone}`} aria-hidden />{p.name}</p>
      <p className="muted mt-1 break-all font-mono text-xs">{p.url ?? 'not configured'}</p>
      <p className="mt-1 text-xs">{p.ok === null ? 'Not configured' : p.ok ? `Healthy · ${p.latencyMs} ms` : `Down · ${p.detail}`}</p>
    </li>
  );
}
