import { KeyRound, LogIn } from 'lucide-react';
import { Notice } from '@/components/ui';
import { safeReturnTo } from '@/lib/admin';
import { ssoInfo } from '@/lib/admin-flows';
import { authMode, devLoginAllowed } from '@/lib/auth';
import { readEnv } from '@/lib/env';
import { first, type SearchParams } from '@/lib/params';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sign in' };

/**
 * Sign-in: SSO (OIDC code + PKCE) when the tenant has it configured; dev-token sign-in only in local/dev/test.
 * The tenant is typed once (or pre-filled from MSN_CONSOLE_TENANT) and the SSO availability is looked up server-side.
 */
export default async function Login({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const next = safeReturnTo(first(sp.next));
  const error = first(sp.error);
  const env = readEnv();
  const tenant = first(sp.tenant) ?? env.MSN_CONSOLE_TENANT ?? '';
  const mode = authMode(process.env);
  const sso = tenant ? await ssoInfo(tenant).catch(() => null) : null;
  const dev = devLoginAllowed(process.env);
  return (
    <div className="w-full max-w-md">
      <div className="mb-8 flex flex-col items-center text-center">
        <span className="grid size-10 place-items-center rounded-xl bg-ink text-base font-bold text-white dark:bg-white dark:text-ink" aria-hidden>M</span>
        <h1 className="mt-5 text-[28px] font-normal">Welcome back</h1>
        <p className="muted mt-1 text-sm">{next !== '/' ? <>Sign in to continue to <span className="mono">{next}</span></> : 'Sign in to the MSN AI SDLC console'}</p>
      </div>
      <div className="space-y-4">
        {error ? <div role="alert" className="rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100">{error}</div> : null}
        {first(sp.expired) === '1' ? <Notice tone="warn">Your session has expired or was revoked. Please sign in again.</Notice> : null}
        {mode === 'dev' ? <Notice tone="info">Dev auth mode is active (MSN_CONSOLE_AUTH_MODE=dev): no sign-in is needed. If you see this page, <code className="mono">MSN_DEV_TOKEN</code> may be missing.</Notice> : null}

        <section className="card space-y-3 text-sm" aria-labelledby="h-org">
          <h2 id="h-org">Organization</h2>
          <form method="get" action="/login" className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="next" value={next} />
            <label className="flex min-w-0 flex-1 flex-col gap-1">Tenant id
              <input name="tenant" defaultValue={tenant} required pattern="[A-Za-z0-9_.:\-]{1,128}" className="font-mono" autoComplete="organization" />
            </label>
            <button className="btn-secondary">Continue</button>
          </form>
          {tenant && sso?.ssoEnabled ? (
            <form method="post" action="/api/auth/sso/start" className="pt-1">
              <input type="hidden" name="tenant" value={tenant} />
              <input type="hidden" name="next" value={next} />
              <button className="btn inline-flex items-center gap-2"><LogIn className="size-4" aria-hidden="true" />Sign in with SSO{sso.provider ? ` (${sso.provider})` : ''}</button>
            </form>
          ) : null}
          {tenant && sso?.passwordLogin ? (
            <form method="post" action="/api/auth/password/login" className={`space-y-3 ${sso.ssoEnabled ? 'border-t border-line pt-3 dark:border-line-dark' : 'pt-1'}`} aria-label="Sign in with e-mail and password">
              <input type="hidden" name="tenant" value={tenant} />
              <input type="hidden" name="next" value={next} />
              <label className="flex flex-col gap-1">E-mail <input name="email" type="email" required defaultValue={first(sp.email) ?? ''} autoComplete="username" maxLength={320} /></label>
              <label className="flex flex-col gap-1">Password <input name="password" type="password" required autoComplete="current-password" maxLength={256} /></label>
              <button className={sso.ssoEnabled ? 'btn-secondary' : 'btn'}>Sign in</button>
              <p className="muted text-xs">Forgot your password? Ask a tenant administrator for a reset link.</p>
            </form>
          ) : null}
          {tenant && !sso?.ssoEnabled && !sso?.passwordLogin ? (
            <Notice tone="muted">No sign-in method is available for <span className="mono">{tenant}</span>{sso === null ? ' (or the platform is unreachable)' : ''}. Ask a tenant admin, or use your invitation link.</Notice>
          ) : null}
        </section>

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
