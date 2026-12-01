import { KeyRound, LogIn } from 'lucide-react';
import { Notice, PageHeader } from '@/components/ui';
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
    <div className="mx-auto max-w-lg">
      <PageHeader title="Sign in" subtitle={next !== '/' ? `Requested: ${next}` : 'MSN AI SDLC console'} />
      <div className="space-y-4">
        {error ? <div role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100">{error}</div> : null}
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
          {tenant ? (
            sso?.ssoEnabled ? (
              <form method="post" action="/api/auth/sso/start" className="pt-1">
                <input type="hidden" name="tenant" value={tenant} />
                <input type="hidden" name="next" value={next} />
                <button className="btn inline-flex items-center gap-2"><LogIn className="size-4" aria-hidden="true" />Sign in with SSO{sso.provider ? ` (${sso.provider})` : ''}</button>
              </form>
            ) : (
              <Notice tone="muted">Single sign-on is not configured for <span className="mono">{tenant}</span>{sso === null ? ' (or the platform is unreachable)' : ''}. Ask a tenant admin to configure it under Administration → SSO, or use your invitation link.</Notice>
            )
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
