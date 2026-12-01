import Link from 'next/link';
import { AiConnectionNotice, AiError } from '@/components/agents/ai-state';
import { SkillForm, SkillVersionActions } from '@/components/agents/skill-controls';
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

            <Section id="h-new" title="New skill">
              <div className="panel p-5"><SkillForm canAuthor={canAuthor} /></div>
            </Section>

            <Section id="h-details" title="Skill details & versions">
              <div className="space-y-4">
                {data.items.map((s) => <SkillDetail key={s.skillId} s={s} canAuthor={canAuthor} canApprove={canApprove} />)}
              </div>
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

function SkillDetail({ s, canAuthor, canApprove }: { s: SkillView; canAuthor: boolean; canApprove: boolean }) {
  const base = s.effective ?? s.versions[0] ?? s.builtin;
  return (
    <details id={skillAnchor(s.skillId)} className="panel p-4 [&[open]>summary]:mb-3">
      <summary className="cursor-pointer text-sm">
        <span className="font-semibold">{base?.title ?? s.skillId}</span> <span className="mono muted">{s.skillId}</span>
        {s.effective ? <span className="muted text-xs"> · {s.effective.source} {s.effective.version}</span> : <span className="text-xs text-amber-700 dark:text-amber-300"> · not active</span>}
      </summary>
      <div className="space-y-4 text-sm">
        {s.effective ? (
          <div>
            <p>{s.effective.summary}</p>
            {s.effective.body ? <pre className="mono mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-sidebar p-3 dark:bg-sidebar-dark">{s.effective.body}</pre> : null}
            <p className="muted mt-2 text-xs">Default roles: {s.defaultRoles.length ? s.defaultRoles.join(', ') : 'none'} · in use by: {s.roles.length ? s.roles.join(', ') : 'none'}</p>
          </div>
        ) : null}
        {s.versions.length ? (
          <TableWrap label={`Versions of ${s.skillId}`}><table className="tbl">
            <thead><tr><th scope="col">Version</th><th scope="col">Status</th><th scope="col">Author</th><th scope="col">Activated</th><th scope="col">Note</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{s.versions.map((v) => (
              <tr key={v.version}>
                <td className="mono">{v.version}</td><td><Badge value={v.status} /></td><td>{v.createdBy}<span className="muted block text-xs"><Time iso={v.createdAt} /></span></td>
                <td>{v.activatedBy ? <>{v.activatedBy}<span className="muted block text-xs"><Time iso={v.activatedAt} /></span></> : <span className="muted">-</span>}</td>
                <td className="text-xs">{v.changeNote || <span className="muted">-</span>}</td>
                <td><SkillVersionActions skillId={s.skillId} version={v.version} status={v.status} canApprove={canApprove} /></td>
              </tr>
            ))}</tbody>
          </table></TableWrap>
        ) : <p className="muted text-xs">Built-in only (agents/skills/{s.skillId}.md). A tenant version shadows it once activated; deprecating that version falls back to the built-in.</p>}
        {base ? (
          <details>
            <summary className="cursor-pointer text-sm font-medium">New version</summary>
            <div className="mt-3"><SkillForm canAuthor={canAuthor} initial={{ skillId: s.skillId, title: base.title, summary: base.summary, body: base.body, keywords: base.keywords, paths: base.paths }} /></div>
          </details>
        ) : null}
      </div>
    </details>
  );
}
