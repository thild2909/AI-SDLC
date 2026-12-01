import { Settings2, ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import { AuditTab } from '@/components/admin/audit-tab';
import { IntegrationsTab } from '@/components/admin/integrations-tab';
import { RolesTab } from '@/components/admin/roles-tab';
import { SsoTab } from '@/components/admin/sso-tab';
import { TeamsTab } from '@/components/admin/teams-tab';
import { TokensTab } from '@/components/admin/tokens-tab';
import { UsersTab } from '@/components/admin/users-tab';
import { ModuleHeader } from '@/components/module-page';
import { Notice } from '@/components/ui';
import { ADMIN_TABS, parseAdminTab } from '@/lib/admin';
import { isAdmin } from '@/lib/auth';
import { first, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Administration' };

export default async function Admin({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const tab = parseAdminTab(first(sp.tab));
  const s = await getSession();
  const header = (
    <ModuleHeader layer="AI Operations & Control" title="Administration" Icon={Settings2}
      subtitle="Users, teams, roles, SSO, integrations and API tokens of your tenant. Every change is an audited, hash-chained event." />
  );
  if (!isAdmin(s)) {
    return (
      <>
        {header}
        <section role="alert" aria-labelledby="h-403" className="card flex items-start gap-3">
          <ShieldAlert className="mt-0.5 size-5 shrink-0 text-red-600" aria-hidden="true" />
          <div className="space-y-1 text-sm">
            <h2 id="h-403">403 — administrators only</h2>
            <p>Your roles ({s?.roles.join(', ') || 'none'}) do not include <span className="mono">admin</span>. Ask a tenant administrator for access.</p>
            <p><Link className="underline" href="/">Back to the overview</Link></p>
          </div>
        </section>
      </>
    );
  }
  const testResult = first(sp.test);
  return (
    <>
      {header}
      <nav aria-label="Administration sections" className="mb-4 overflow-x-auto">
        <ul className="flex min-w-max gap-1 border-b border-zinc-200 dark:border-zinc-800">
          {ADMIN_TABS.map((t) => (
            <li key={t.id}>
              <Link href={`/admin?tab=${t.id}`} aria-current={t.id === tab ? 'page' : undefined}
                className={`inline-block rounded-t-md px-3 py-2 text-sm ${t.id === tab ? 'border-b-2 border-sky-600 font-semibold' : 'muted hover:text-zinc-900 dark:hover:text-zinc-100'}`}>{t.label}</Link>
            </li>
          ))}
        </ul>
      </nav>
      {tab === 'sso' && testResult ? <div className="mb-4"><Notice tone={testResult === 'ok' ? 'ok' : 'bad'}>Test login {testResult === 'ok' ? 'succeeded' : 'failed'}{first(sp.error) ? `: ${first(sp.error)}` : ''} — details below under “Last test”.</Notice></div> : null}
      {tab === 'users' ? <UsersTab /> : null}
      {tab === 'teams' ? <TeamsTab /> : null}
      {tab === 'roles' ? <RolesTab /> : null}
      {tab === 'sso' ? <SsoTab /> : null}
      {tab === 'integrations' ? <IntegrationsTab /> : null}
      {tab === 'tokens' ? <TokensTab /> : null}
      {tab === 'audit' ? <AuditTab /> : null}
    </>
  );
}
