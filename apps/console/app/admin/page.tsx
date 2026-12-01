import { KeyRound, Plug, Settings2, Shield, Users } from 'lucide-react';
import { CapabilityGrid, ModuleHeader, NotConnected, RelatedLinks } from '@/components/module-page';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Administration' };

export default async function Admin() {
  const s = await getSession();
  return (
    <>
      <ModuleHeader layer="AI Operations & Control" title="Administration" Icon={Settings2}
        subtitle="Users, roles, permissions and integrations shared by all three experience layers (one identity, permission and data layer)." />
      <section className="panel mb-6 p-5" aria-label="Your session">
        <h2 className="mb-2">Your session</h2>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="muted">Subject</dt><dd>{s?.subject ?? '—'}</dd>
          <dt className="muted">Tenant</dt><dd>{s?.tenant ?? '—'}</dd>
          <dt className="muted">Auth mode</dt><dd>{s?.mode ?? '—'}</dd>
          <dt className="muted">Roles</dt><dd>{s?.roles.join(', ') || '—'}</dd>
        </dl>
      </section>
      <NotConnected><strong>Coming soon.</strong> User, role and integration management needs an admin API on the platform; OIDC sign-in (code + PKCE) is still a placeholder.</NotConnected>
      <CapabilityGrid title="Planned capabilities" items={[
        { title: 'Users & teams', detail: 'Invite, deactivate, team membership.', Icon: Users },
        { title: 'Roles & permissions', detail: 'member, lead, approver, admin, auditor — per project.', Icon: Shield },
        { title: 'SSO / OIDC', detail: 'Identity provider, claims mapping, session policy.', Icon: KeyRound },
        { title: 'Integrations', detail: 'Git providers, CI, issue trackers, chat, MCP servers.', Icon: Plug },
      ]} />
      <RelatedLinks links={[
        { href: '/projects', label: 'Projects', detail: 'Create projects and add repositories' },
        { href: '/policies', label: 'Policy settings', detail: 'Admins can edit policy settings' },
      ]} />
    </>
  );
}
