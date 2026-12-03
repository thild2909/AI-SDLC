import Link from 'next/link';
import { AiConnectionNotice, AiError } from '@/components/agents/ai-state';
import { SkillForm, SkillVersionActions } from '@/components/agents/skill-controls';
import { SkillDetailCard } from '@/components/agents/skill-detail';
import { BackLink, Badge, Empty, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { ROLE_LABELS, skillAnchor } from '@/lib/agents';
import { hasRole } from '@/lib/auth';
import { aiConnection, skillsApi, type SkillProposal, type SkillView } from '@/lib/server/ai';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Skills · Agents' };

/**
 * Skill management: built-in skills (agents/skills/*.md) + tenant skill versions (draft → active → deprecated), which
 * roles use each skill, and consolidation proposals. Skill text is injected into agent context as approved
 * instructions, so authoring (lead/admin) and activation (admin/approver; four-eyes in production) are separate steps.
 */
export default async function Skills() {
  const [conn, session] = await Promise.all([aiConnection(), getSession()]);
  const canAuthor = hasRole(session, 'lead', 'admin');
  const canApprove = hasRole(session, 'admin', 'approver');
  let data: { items: SkillView[]; proposals: SkillProposal[] } | null = null;
  let error: unknown = null;
  if (conn.state === 'connected') {
    try { data = await skillsApi.catalog(); } catch (e) { error = e; }
  }
  const drafts = data?.items.flatMap((s) => s.versions.filter((v) => v.status === 'draft')) ?? [];
  return (
    <>
      <BackLink href="/agents" label="Agents" />
      <PageHeader title="Skills" subtitle={<>Reusable know-how for agents. The summary is always loaded; the full guidance only when it matches the task. Assign skills on each <Link href="/agents">agent</Link> page.</>} />
      <div className="mt-4 space-y-6">
        <AiConnectionNotice conn={conn} />
        {error ? <AiError error={error} context="skills catalogue" /> : null}
        {data ? (
          <>
            {drafts.length ? (
              <Section id="h-drafts" title={`Drafts waiting for activation (${drafts.length})`}>
                <ul className="space-y-2">
                  {drafts.map((v) => (
                    <li key={`${v.skillId}@${v.version}`} className="panel flex flex-wrap items-center gap-3 p-3 text-sm">
                      <a href={`#${skillAnchor(v.skillId)}`} className="font-medium">{v.title}</a>
                      <span className="mono muted">{v.skillId}@{v.version}</span>
                      <span className="muted text-xs">by {v.createdBy} · <Time iso={v.createdAt} /></span>
                      <span className="flex-1" />
                      <SkillVersionActions skillId={v.skillId} version={v.version} status={v.status} canApprove={canApprove} />
                    </li>
                  ))}
                </ul>
              </Section>
            ) : null}

            <Section id="h-catalog" title={`Catalogue (${data.items.length})`}>
              <div className="card"><TableWrap label="Skills"><table className="tbl">
                <thead><tr><th scope="col">Skill</th><th scope="col">In effect</th><th scope="col">Triggers</th><th scope="col">Used by</th></tr></thead>
                <tbody>{data.items.map((s) => (
                  <tr key={s.skillId}>
                    <td><a href={`#${skillAnchor(s.skillId)}`} className="font-medium">{s.effective?.title ?? s.versions[0]?.title ?? s.skillId}</a> <span className="mono muted block">{s.skillId}</span></td>
                    <td>{s.effective ? <><span className="mono">{s.effective.version}</span> <Badge value={s.effective.source} /></> : <span className="muted">none active</span>}</td>
                    <td className="mono muted">{s.effective ? [...s.effective.keywords, ...s.effective.paths].slice(0, 4).join(', ') || (s.effective.body ? `title: ${s.effective.title}` : '-') : '-'}</td>
                    <td>{s.roles.length ? s.roles.map((r) => <Link key={r} href={`/agents/${r}`} className="mr-1.5 whitespace-nowrap">{ROLE_LABELS[r] ?? r}</Link>) : <span className="muted">no role</span>}</td>
                  </tr>
                ))}</tbody>
              </table></TableWrap></div>
            </Section>

            <section aria-labelledby="h-details" className="space-y-3">
              <div>
                <h2 id="h-details" className="text-body font-semibold">Skill details & versions</h2>
                <p className="muted text-xs">Each skill goes through three steps: author a draft (lead/admin) → activate it (admin/approver) → live in agent context. Open a skill to see its current step and next action.</p>
              </div>
              <div className="space-y-3">
                {data.items.map((s) => <SkillDetailCard key={s.skillId} s={s} anchor={skillAnchor(s.skillId)} canAuthor={canAuthor} canApprove={canApprove} />)}
              </div>
            </section>

            <Section id="h-new" title="New skill">
              <SkillForm canAuthor={canAuthor} />
            </Section>

            <Section id="h-proposals" title="Consolidation proposals">
              <p className="muted mb-2 text-xs">Playbooks suggested from memory. Recreate one as a skill above to review and activate it.</p>
              {data.proposals.length === 0 ? <Empty>No proposals.</Empty> : (
                <div className="card"><TableWrap label="Proposals"><table className="tbl">
                  <thead><tr><th scope="col">Skill</th><th scope="col">Description</th><th scope="col">Status</th><th scope="col">Created</th></tr></thead>
                  <tbody>{data.proposals.map((p) => <tr key={`${p.skillId}@${p.version}`}><td className="mono">{p.skillId}@{p.version}</td><td>{p.description}</td><td><Badge value={p.status} /></td><td><Time iso={p.createdAt} /></td></tr>)}</tbody>
                </table></TableWrap></div>
              )}
            </Section>
          </>
        ) : null}
      </div>
    </>
  );
}
