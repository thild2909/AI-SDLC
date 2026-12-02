import { KeyRound } from 'lucide-react';
import { Notice } from '@/components/ui';
import { passwordResetInfo, PlatformAuthError } from '@/lib/admin-flows';
import { first, type SearchParams } from '@/lib/params';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Set a new password' };

/** Admin-issued, single-use password reset link (`/login/reset?token=msnrst…`). */
export default async function ResetPassword({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const token = first(sp.token) ?? '';
  const error = first(sp.error);
  let info: Awaited<ReturnType<typeof passwordResetInfo>> | null = null;
  let problem: string | null = null;
  if (token) {
    try { info = await passwordResetInfo(token); } catch (e) { problem = e instanceof PlatformAuthError ? e.problem.detail : 'The link could not be checked.'; }
  }
  return (
    <div className="w-full max-w-md">
      <div className="mb-8 flex flex-col items-center text-center">
        <svg viewBox="0 0 24 24" className="size-10 text-brand-500" fill="currentColor" aria-hidden><path d="M12 2c.5 4.6 2.4 7.5 10 10-7.6 2.5-9.5 5.4-10 10-.5-4.6-2.4-7.5-10-10 7.6-2.5 9.5-5.4 10-10Z" /></svg>
        <h1 className="mt-5 text-display-sm font-semibold tracking-tight">Set a new password</h1>
      </div>
      <div className="card space-y-3 text-sm">
        {error ? <div role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100">{error}</div> : null}
        {!token ? <Notice tone="warn">This link has no reset token. Open the full link your administrator sent you.</Notice> : null}
        {problem ? <Notice tone="bad">{problem} Ask your administrator for a new link.</Notice> : null}
        {info ? (
          <form method="post" action="/api/auth/password/reset" className="space-y-3">
            <input type="hidden" name="token" value={token} />
            <input type="email" name="username" value={info.email ?? ''} autoComplete="username" readOnly hidden />
            <p>Account <strong>{info.email}</strong> in <span className="mono">{info.tenantId}</span>.</p>
            <p className="muted">At least {info.minPasswordLength} characters; a long passphrase is best. Setting it signs out your other sessions.</p>
            <label className="flex flex-col gap-1">New password <input name="password" type="password" required minLength={info.minPasswordLength} maxLength={256} autoComplete="new-password" /></label>
            <label className="flex flex-col gap-1">Confirm password <input name="confirm" type="password" required minLength={info.minPasswordLength} maxLength={256} autoComplete="new-password" /></label>
            <button className="btn inline-flex items-center gap-2"><KeyRound className="size-4" aria-hidden="true" />Set password and sign in</button>
          </form>
        ) : null}
      </div>
    </div>
  );
}
