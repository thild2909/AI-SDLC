import { KeyRound, LogIn } from 'lucide-react';
import { Notice } from '@/components/ui';
import { safeReturnTo } from '@/lib/admin';
import { ssoInfo } from '@/lib/admin-flows';
import { authMode, devLoginAllowed } from '@/lib/auth';
import { readEnv } from '@/lib/env';
import { first, type SearchParams } from '@/lib/params';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sign in' };

const TENANT_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

/** `?orgs=` set by the password route when one account matched several organizations (ids + names only). */
function parseOrgs(raw: string | undefined): { tenantId: string; name: string }[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    return v.flatMap((o) => {
      const t = (o as { tenantId?: unknown }).tenantId;
      const n = (o as { name?: unknown }).name;
      return typeof t === 'string' && TENANT_RE.test(t) ? [{ tenantId: t, name: typeof n === 'string' ? n.slice(0, 120) : t }] : [];
    }).slice(0, 25);
  } catch { return []; }
}

/**
 * Sign-in, e-mail first (like most SaaS apps): e-mail + password, the platform finds the organization from the e-mail.
 * If the same account exists in several organizations the user picks one. SSO is a secondary option that needs the
 * organization id (pre-filled from MSN_CONSOLE_TENANT). Dev-token sign-in only in local/dev/test.
 */
export default async function Login({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const next = safeReturnTo(first(sp.next));
  const error = first(sp.error);
  const email = first(sp.email) ?? '';
  const env = readEnv();
  const pickedTenant = first(sp.tenant);
  const tenant = pickedTenant && TENANT_RE.test(pickedTenant) ? pickedTenant : '';
  const ssoTenant = tenant || env.MSN_CONSOLE_TENANT || '';
  const orgs = parseOrgs(first(sp.orgs));
  const mode = authMode(process.env);
  const sso = ssoTenant ? await ssoInfo(ssoTenant).catch(() => null) : null;
  const ssoOpen = first(sp.sso) === '1';
  const dev = devLoginAllowed(process.env);
  return (
    <div className="w-full max-w-md">
      <div className="mb-8 flex flex-col items-center text-center">
        <svg viewBox="0 0 24 24" className="size-10 text-brand-500" fill="currentColor" aria-hidden><path d="M12 2c.5 4.6 2.4 7.5 10 10-7.6 2.5-9.5 5.4-10 10-.5-4.6-2.4-7.5-10-10 7.6-2.5 9.5-5.4 10-10Z" /></svg>
        <h1 className="mt-5 text-display-sm font-semibold tracking-tight">Welcome back</h1>
        <p className="muted mt-1 text-sm">{next !== '/' ? <>Sign in to continue to <span className="mono">{next}</span></> : 'Sign in to the MSN AI SDLC console'}</p>
      </div>
      <div className="space-y-4">
        {error ? <div role="alert" className="rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100">{error}</div> : null}
        {first(sp.expired) === '1' ? <Notice tone="warn">Your session has expired or was revoked. Please sign in again.</Notice> : null}
        {mode === 'dev' ? <Notice tone="info">Dev auth mode is active (MSN_CONSOLE_AUTH_MODE=dev): no sign-in is needed. If you see this page, <code className="mono">MSN_DEV_TOKEN</code> may be missing.</Notice> : null}

        {orgs.length ? (
          <section className="card space-y-3 text-sm" aria-labelledby="h-orgs">
            <h2 id="h-orgs">Choose an organization</h2>
            <p className="muted"><span className="mono">{email}</span> belongs to several organizations. Pick one and enter your password again.</p>
            <form method="post" action="/api/auth/password/login" className="space-y-3">
              <input type="hidden" name="next" value={next} />
              <input type="hidden" name="email" value={email} />
              <fieldset className="space-y-2">
                <legend className="sr-only">Organization</legend>
                {orgs.map((o, i) => (
                  <label key={o.tenantId} className="flex cursor-pointer items-center gap-3 rounded-lg border border-line px-3 py-2 dark:border-line-dark">
                    <input type="radio" name="tenant" value={o.tenantId} required defaultChecked={i === 0} />
                    <span className="min-w-0 flex-1"><span className="block truncate">{o.name}</span>{o.name !== o.tenantId ? <span className="muted mono block truncate text-xs">{o.tenantId}</span> : null}</span>
                  </label>
                ))}
              </fieldset>
              <label className="flex flex-col gap-1">Password <input name="password" type="password" required autoFocus autoComplete="current-password" maxLength={256} /></label>
              <button className="btn w-full">Continue</button>
              <a href={`/login?${new URLSearchParams({ email, next })}`} className="muted block text-center text-xs underline">Use a different account</a>
            </form>
          </section>
        ) : (
          <section className="card space-y-3 text-sm" aria-labelledby="h-signin">
            <h2 id="h-signin" className="sr-only">Sign in with e-mail and password</h2>
            <form method="post" action="/api/auth/password/login" className="space-y-3">
              <input type="hidden" name="next" value={next} />
              {tenant ? <input type="hidden" name="tenant" value={tenant} /> : null}
              <label className="flex flex-col gap-1">E-mail <input name="email" type="email" required autoFocus={!email} defaultValue={email} autoComplete="username" maxLength={320} placeholder="you@company.com" /></label>
              <label className="flex flex-col gap-1">Password <input name="password" type="password" required autoFocus={!!email} autoComplete="current-password" maxLength={256} /></label>
              <button className="btn w-full">Sign in</button>
              <p className="muted text-xs">Forgot your password? Ask an administrator of your organization for a reset link.</p>
            </form>
          </section>
        )}

        <details className="card text-sm" open={ssoOpen}>
          <summary className="inline-flex cursor-pointer items-center gap-2"><LogIn className="size-4" aria-hidden="true" />Sign in with SSO</summary>
          <div className="mt-3 space-y-3">
            <form method="get" action="/login" className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="next" value={next} />
              <input type="hidden" name="sso" value="1" />
              {email ? <input type="hidden" name="email" value={email} /> : null}
              <label className="flex min-w-0 flex-1 flex-col gap-1">Organization ID
                <input name="tenant" defaultValue={ssoTenant} required pattern="[A-Za-z0-9_.:\-]{1,128}" className="font-mono" autoComplete="organization" />
              </label>
              <button className="btn-secondary">Continue</button>
            </form>
            {ssoTenant && sso?.ssoEnabled ? (
              <form method="post" action="/api/auth/sso/start">
                <input type="hidden" name="tenant" value={ssoTenant} />
                <input type="hidden" name="next" value={next} />
                <button className="btn inline-flex items-center gap-2"><LogIn className="size-4" aria-hidden="true" />Continue with SSO{sso.provider ? ` (${sso.provider})` : ''}</button>
              </form>
            ) : null}
            {ssoTenant && ssoOpen && !sso?.ssoEnabled ? (
              <Notice tone="muted">Single sign-on is not set up for <span className="mono">{ssoTenant}</span>{sso === null ? ' (or the platform is unreachable)' : ''}. Sign in with your e-mail and password instead.</Notice>
            ) : null}
          </div>
        </details>

        {dev && mode === 'oidc' ? (
          <section className="card space-y-3 text-sm" aria-labelledby="h-dev">
            <h2 id="h-dev" className="inline-flex items-center gap-2"><KeyRound className="size-4" aria-hidden="true" />Developer sign-in</h2>
            <p className="muted">Local / dev / test only: paste a token from the platform&apos;s <code className="mono">MSN_AUTH_DEV_TOKENS</code> (e.g. <code className="mono">dev-acme</code>). Disabled when MSN_ENV is staging or prod.</p>
            <form method="post" action="/api/auth/dev-login" className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="next" value={next} />
              <label className="flex min-w-0 flex-1 flex-col gap-1">Dev token <input name="token" type="password" required autoComplete="off" className="font-mono" /></label>
              <button className="btn-secondary">Sign in</button>
            </form>
          </section>
        ) : null}
      </div>
    </div>
  );
}
