import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AiConnectionNotice, AiError } from '@/components/agents/ai-state';
import { RoleSkillsEditor } from '@/components/agents/skill-controls';
import { Empty, KeyValues, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { ROLE_LABELS } from '@/lib/agents';
import { hasRole } from '@/lib/auth';
import { aiConnection, isAgentRole, skillsApi } from '@/lib/server/ai';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ role: string }> }) {
  const { role } = await params;
  return { title: `${isAgentRole(role) ? ROLE_LABELS[role] : 'Agent'} · Agents` };
}

/** One agent role: typed metadata, capabilities, the tenant's skill set (editable) and the compiled prompt. */
export default async function AgentRole({ params }: { params: Promise<{ role: string }> }) {
  const { role } = await params;
  if (!isAgentRole(role)) notFound();
  const [conn, session] = await Promise.all([aiConnection(), getSession()]);
  const title = ROLE_LABELS[role];
  if (conn.state !== 'connected') {
    return (<><PageHeader title={title} subtitle={<Link href="/agents">All agents</Link>} /><div className="mt-4"><AiConnectionNotice conn={conn} /></div></>);
  }
  let loaded;
  try {
    loaded = await Promise.all([skillsApi.roles(), skillsApi.catalog(), skillsApi.history(role), skillsApi.prompt(role)]);
  } catch (e) {
    return (<><PageHeader title={title} subtitle={<Link href="/agents">All agents</Link>} /><div className="mt-4"><AiError error={e} context={`${role} agent`} /></div></>);
  }
  const [roles, catalog, history, prompt] = loaded;
  const r = roles.items.find((x) => x.role === role);
  if (!r) notFound();
  const available = catalog.items.filter((s) => s.effective).map((s) => ({ skillId: s.skillId, title: s.effective!.title, summary: s.effective!.summary, source: s.effective!.source }));
  return (
    <>
      <PageHeader title={title} subtitle={<><Link href="/agents">All agents</Link> · <span className="mono">{r.role}@{r.version}</span></>} />
      <div className="mt-4 space-y-6">
        <p className="max-w-3xl text-sm">{r.description}</p>
        <Section id="h-meta" title="Definition">
          <div className="panel p-4"><KeyValues items={[
            ['Model tier', r.modelTierHint], ['Side-effect ceiling', r.sideEffectCeiling], ['Sandbox', r.sandboxProfile],
            ['Hooks profile', r.hooksProfile], ['Output schema', <span key="o" className="mono">{r.outputSchema}</span>],
            ['Allowed capabilities', <span key="a" className="mono">{r.allowedCapabilities.join(', ') || '-'}</span>],
            ['Denied capabilities', <span key="d" className="mono">{r.deniedCapabilities.join(', ') || '-'}</span>],
          ]} /></div>
        </Section>

        <Section id="h-skills" title="Skills">
          <div className="panel p-4">
            <p className="muted mb-3 text-xs">Default from <span className="mono">agents/roles/{r.role}.json</span>: {r.defaultSkills.join(', ') || 'none'}. Changes are stored per tenant as a diff against the default and apply to the next context build.{r.updatedBy ? <> Last changed by {r.updatedBy}, <Time iso={r.updatedAt} />.</> : null}</p>
            <RoleSkillsEditor role={r.role} initial={r.skills} defaults={r.defaultSkills} version={r.bindingVersion} available={available} canEdit={hasRole(session, 'lead', 'admin')} />
          </div>
        </Section>

        <Section id="h-history" title="Skill set history">
          {history.items.length === 0 ? <Empty>Never changed. The role default applies.</Empty> : (
            <div className="card"><TableWrap label="Skill set history"><table className="tbl">
              <thead><tr><th scope="col">Version</th><th scope="col">Added</th><th scope="col">Removed</th><th scope="col">By</th><th scope="col">When</th></tr></thead>
              <tbody>{history.items.map((h) => <tr key={h.version}><td className="mono">{h.version}</td><td className="mono">{h.add.join(', ') || '-'}</td><td className="mono">{h.remove.join(', ') || '-'}</td><td>{h.updatedBy}</td><td><Time iso={h.updatedAt} /></td></tr>)}</tbody>
            </table></TableWrap></div>
          )}
        </Section>

        <Section id="h-prompt" title="Compiled prompt">
          <details className="panel p-4">
            <summary className="cursor-pointer text-sm">Vendor-neutral system prompt with this tenant&apos;s skills ({prompt.skills.length})</summary>
            <pre className="mono mt-3 max-h-[32rem] overflow-auto whitespace-pre-wrap">{prompt.prompt}</pre>
          </details>
        </Section>
      </div>
    </>
  );
}
