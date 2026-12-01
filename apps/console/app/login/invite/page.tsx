import { MailCheck } from 'lucide-react';
import { Notice, PageHeader } from '@/components/ui';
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
    <div className="mx-auto max-w-lg">
      <PageHeader title="Accept invitation" subtitle="Join your organization on the MSN AI SDLC console" />
      <div className="card space-y-3 text-sm">
        {error ? <div role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100">{error}</div> : null}
        {!token ? <Notice tone="warn">This link has no invitation token. Open the full link you received.</Notice> : null}
        {problem ? <Notice tone="bad">{problem}</Notice> : null}
        {info ? (
          <>
            <p>You were invited to tenant <span className="mono">{info.tenantId}</span>{info.email ? <> as <strong>{info.email}</strong></> : null}.</p>
            <p className="muted">{info.ssoEnabled ? `You will sign in with your organization's identity provider${info.provider ? ` (${info.provider})` : ''}; the e-mail must match the invitation.` : 'Accepting activates your account and signs you in. Invitations are single-use.'}</p>
            <form method="post" action="/api/auth/invite">
              <input type="hidden" name="token" value={token} />
              <button className="btn inline-flex items-center gap-2"><MailCheck className="size-4" aria-hidden="true" />{info.ssoEnabled ? 'Accept and sign in with SSO' : 'Accept invitation'}</button>
            </form>
          </>
        ) : null}
      </div>
    </div>
  );
}
