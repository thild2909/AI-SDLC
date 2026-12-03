import { Key, KeyRound, ScrollText, Settings2, ShieldCheck, UserRound, UsersRound, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AuditTab } from '@/components/admin/audit-tab';
import { AuthPolicyCard } from '@/components/admin/auth-policy';
import { Forbidden } from '@/components/forbidden';
import { RolesTab } from '@/components/admin/roles-tab';
import { SsoTab } from '@/components/admin/sso-tab';
import { TeamsTab } from '@/components/admin/teams-tab';
import { TokensTab } from '@/components/admin/tokens-tab';
import { UsersTab } from '@/components/admin/users-tab';
import { ModuleHeader } from '@/components/module-page';
import { Notice } from '@/components/ui';
import { ADMIN_TABS, parseAdminTab, type AdminTab } from '@/lib/admin';
import { first, type SearchParams } from '@/lib/params';
import { allowedAdminTabs, routeRequirement } from '@/lib/permissions';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Administration' };

const ICONS: Record<AdminTab, LucideIcon> = {
  users: UserRound, teams: UsersRound, roles: ShieldCheck, sso: KeyRound, tokens: Key, audit: ScrollText,
};

export default async function Admin({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  // Integrations are managed with the other connectors in Plugins → Connectors.
  if (first(sp.tab) === 'integrations') redirect('/plugins?tab=connectors');
  const s = await getSession();
  // Admins see every tab; auditors only the audit log (admin.audit.read). The platform enforces each tab's API.
  const allowed = allowedAdminTabs(s);
  const tabs = ADMIN_TABS.filter((t) => allowed.includes(t.id));
  const requested = parseAdminTab(first(sp.tab));
  const tab: AdminTab = allowed.includes(requested) ? requested : (tabs[0]?.id ?? requested);
  const groups = [...new Set(tabs.map((t) => t.group))];
  const header = (
    <ModuleHeader layer="AI Operations & Control" title="Administration" Icon={Settings2}
      subtitle="People, access and sign-in. Connectors live in Plugins. Every change is audited." />
  );
  if (!tabs.length) return <>{header}<Forbidden title="Admins only" need={routeRequirement('/admin')} roles={s?.roles} /></>;
  const current = tabs.find((t) => t.id === tab) ?? tabs[0]!;
  const testResult = first(sp.test);
  return (
    <>
      {header}
      <div className="grid gap-6 lg:grid-cols-[210px_minmax(0,1fr)] lg:gap-10">
        <nav aria-label="Administration sections" className="lg:sticky lg:top-6 lg:self-start">
          {/* Small screens: one scrollable row of pills. Large screens: grouped vertical list. */}
          <ul className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 lg:hidden">
            {tabs.map((t) => (
              <li key={t.id}><Link href={`/admin?tab=${t.id}`} aria-current={t.id === tab ? 'page' : undefined} className="pill">{t.label}</Link></li>
            ))}
          </ul>
          <div className="hidden space-y-5 lg:block">
            {groups.map((g) => (
              <div key={g}>
                <p className="eyebrow mb-1 px-3">{g}</p>
                <ul className="space-y-0.5">
                  {tabs.filter((t) => t.group === g).map((t) => {
                    const Icon = ICONS[t.id];
                    const on = t.id === tab;
                    return (
                      <li key={t.id}>
                        <Link href={`/admin?tab=${t.id}`} aria-current={on ? 'page' : undefined}
                          className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm no-underline transition-colors hover:no-underline ${on ? 'bg-hover font-medium text-ink dark:bg-hover-dark dark:text-white' : 'text-zinc-600 hover:bg-sidebar hover:text-ink dark:text-zinc-400 dark:hover:bg-sidebar-dark dark:hover:text-white'}`}>
                          <Icon className="size-4 shrink-0" strokeWidth={1.75} aria-hidden />{t.label}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        </nav>

        <div className="min-w-0">
          <header className="mb-5">
            <h2 className="text-xl">{current.label}</h2>
            <p className="muted mt-0.5 text-sm">{current.hint}</p>
          </header>
          {tab === 'sso' && testResult ? <div className="mb-4"><Notice tone={testResult === 'ok' ? 'ok' : 'bad'}>Test login {testResult === 'ok' ? 'succeeded' : 'failed'}{first(sp.error) ? `: ${first(sp.error)}` : ''}. See “Last test” below.</Notice></div> : null}
          {tab === 'users' ? <UsersTab /> : null}
          {tab === 'teams' ? <TeamsTab /> : null}
          {tab === 'roles' ? <RolesTab /> : null}
          {tab === 'sso' ? <div className="space-y-6"><AuthPolicyCard /><SsoTab /></div> : null}
          {tab === 'tokens' ? <TokensTab /> : null}
          {tab === 'audit' ? <AuditTab /> : null}
        </div>
      </div>
    </>
  );
}
