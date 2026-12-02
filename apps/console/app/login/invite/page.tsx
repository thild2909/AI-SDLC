import { MailCheck } from 'lucide-react';
import { Notice } from '@/components/ui';
import { invitationInfo, PlatformAuthError } from '@/lib/admin-flows';
import { first, type SearchParams } from '@/lib/params';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Accept invitation' };

export default async function AcceptInvitation({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const token = first(sp.token) ?? '';
  const error = first(sp.error);
  let info: Awaited<ReturnType<typeof invitationInfo>> | null = null;
  let problem: string | null = null;
  if (token) {
    try { info = await invitationInfo(token); } catch (e) { problem = e instanceof PlatformAuthError ? e.problem.detail : 'The invitation could not be checked.'; }
  }
  return (
    <div className="w-full max-w-md">
      <div className="mb-8 flex flex-col items-center text-center">
        <svg viewBox="0 0 24 24" className="size-10 text-brand-500" fill="currentColor" aria-hidden><path d="M12 2c.5 4.6 2.4 7.5 10 10-7.6 2.5-9.5 5.4-10 10-.5-4.6-2.4-7.5-10-10 7.6-2.5 9.5-5.4 10-10Z" /></svg>
        <h1 className="mt-5 text-display-sm font-semibold tracking-tight">Accept invitation</h1>
        <p className="muted mt-1 text-sm">Join your organization on the MSN AI SDLC console</p>
      </div>
      <div className="card space-y-3 text-sm">
        {error ? <div role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100">{error}</div> : null}
        {!token ? <Notice tone="warn">This link has no invitation token. Open the full link you received.</Notice> : null}
        {problem ? <Notice tone="bad">{problem}</Notice> : null}
        {info ? (
          <>
            <p>You were invited to tenant <span className="mono">{info.tenantId}</span>{info.email ? <> as <strong>{info.email}</strong></> : null}.</p>
            {info.passwordLogin ? (
              <form method="post" action="/api/auth/invite" className="space-y-3" aria-label="Accept with a password">
                <input type="hidden" name="token" value={token} />
                <input type="hidden" name="method" value="password" />
                <input type="email" name="username" value={info.email ?? ''} autoComplete="username" readOnly hidden />
                <p className="muted">Choose a password to activate your account (at least {info.minPasswordLength} characters; a long passphrase is best). Invitations are single-use.</p>
                <label className="flex flex-col gap-1">Password <input name="password" type="password" required minLength={info.minPasswordLength} maxLength={256} autoComplete="new-password" /></label>
                <label className="flex flex-col gap-1">Confirm password <input name="confirm" type="password" required minLength={info.minPasswordLength} maxLength={256} autoComplete="new-password" /></label>
                <button className="btn inline-flex items-center gap-2"><MailCheck className="size-4" aria-hidden="true" />Set password and accept</button>
              </form>
            ) : null}
            {info.ssoEnabled || !info.passwordLogin ? (
              <>
                {info.passwordLogin ? <p className="muted border-t border-line pt-3 dark:border-line-dark">Or:</p> : null}
                <p className="muted">{info.ssoEnabled ? `Sign in with your organization's identity provider${info.provider ? ` (${info.provider})` : ''}; the e-mail must match the invitation.` : 'Accepting activates your account and signs you in once; without SSO or a password you will need a new invitation after this session ends.'}</p>
                <form method="post" action="/api/auth/invite">
                  <input type="hidden" name="token" value={token} />
                  <button className={info.passwordLogin ? 'btn-secondary' : 'btn inline-flex items-center gap-2'}>{info.ssoEnabled ? 'Accept and sign in with SSO' : 'Accept invitation'}</button>
                </form>
              </>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
