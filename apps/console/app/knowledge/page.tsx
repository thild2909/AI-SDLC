import { BookOpen, Building2, FileText, FolderKanban, GraduationCap, Bot, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { AccessRoleEditor, CreateItemForm, LearningActions, UploadForm } from '@/components/knowledge/forms';
import { Badge, Empty, ErrorPanel, Mono, Notice, PageHeader, PillNav, Section, StatTile, TabNav, TableWrap, Time } from '@/components/ui';
import { hasRole, isAdmin } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { DOMAINS, ITEM_STATUSES, ITEM_TYPES, KBS, KB_INFO, SOURCE_STATUSES, accessGrid, domainsByStage, humanize, type CatalogView, type Kb, type KnowledgeDomain } from '@/lib/knowledge';
import { first, firstOf, withParams, type SearchParams } from '@/lib/params';
import { AiNotConnectedError, aiConnection } from '@/lib/server/ai';
import { learningApi, type LearningEffectiveness, type LearningRecord } from '@/lib/server/knowledge';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Knowledge' };

const TABS = ['overview', 'catalog', 'items', 'documents', 'access', 'learning'] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, string> = { overview: 'Overview', catalog: 'Catalog', items: 'Items', documents: 'Documents', access: 'Access matrix', learning: 'Learning' };
const KB_ICON: Record<Kb, ReactNode> = {
  organization: <Building2 className="size-[18px]" strokeWidth={1.75} aria-hidden />, project: <FolderKanban className="size-[18px]" strokeWidth={1.75} aria-hidden />,
  agent: <Bot className="size-[18px]" strokeWidth={1.75} aria-hidden />, harness: <ShieldCheck className="size-[18px]" strokeWidth={1.75} aria-hidden />,
  learning: <GraduationCap className="size-[18px]" strokeWidth={1.75} aria-hidden />,
};

export default async function Knowledge({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const tab: Tab = firstOf(sp.tab, TABS) ?? 'overview';
  const kb = firstOf(sp.kb, KBS);
  const domain = firstOf(sp.domain, DOMAINS);
  const projectId = first(sp.projectId);
  const client = await api();
  const [domains, catalog, projects, session] = await Promise.all([
    settle(client.knowledge.domains.query()),
    settle(client.knowledge.catalog.query({ ...(kb ? { kb } : {}), ...(domain ? { domain } : {}), ...(projectId ? { projectId } : {}), q: first(sp.q), limit: 200 })),
    settle(client.projects.list.query()),
    getSession(),
  ]);
  const projectList = projects.ok ? projects.data.items.map((p) => ({ projectId: p.projectId, name: p.name })) : [];
  const href = (t: Tab, extra: Record<string, string | undefined> = {}) => `/knowledge${withParams({}, { tab: t === 'overview' ? undefined : t, ...extra })}`;
  const totals = catalog.ok ? catalog.data.totals : null;

  return (
    <>
      <PageHeader title="Knowledge" subtitle="What the platform knows across 5 knowledge bases and 12 SDLC domains. Stage gates propose new versions; people approve them." />
      <section aria-label="Knowledge bases" className="mb-8 grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        {KBS.map((k) => (
          <Link key={k} href={href('catalog', { kb: k })} className="block">
            <StatTile icon={KB_ICON[k]} label={KB_INFO[k].title} value={totals ? totals.byKb[k] ?? 0 : '-'} hint={KB_INFO[k].hint} />
          </Link>
        ))}
      </section>
      <TabNav label="Knowledge sections" items={TABS.map((t) => ({ href: href(t), label: TAB_LABEL[t], active: tab === t }))} />

      {tab === 'overview' ? (!domains.ok ? <ErrorPanel error={domains.error} context="knowledge.domains" /> : !catalog.ok ? <ErrorPanel error={catalog.error} context="knowledge.catalog" />
        : <Overview domains={domains.data} catalog={catalog.data} href={href} />) : null}
      {tab === 'catalog' ? (!catalog.ok ? <ErrorPanel error={catalog.error} context="knowledge.catalog" />
        : <Catalog catalog={catalog.data} sp={sp} projects={projectList} />) : null}
      {tab === 'items' ? <Items sp={sp} projects={projectList} canTenantWide={hasRole(session, 'lead', 'admin')} canWrite={hasRole(session, 'member', 'lead', 'approver', 'admin')} /> : null}
      {tab === 'documents' ? <Documents sp={sp} projects={projectList} canTenantWide={hasRole(session, 'lead', 'admin')} canWrite={hasRole(session, 'member', 'lead', 'approver', 'admin')} /> : null}
      {tab === 'access' ? <Access role={first(sp.role)} admin={isAdmin(session)} /> : null}
      {tab === 'learning' ? <Learning sp={sp} canAct={hasRole(session, 'lead', 'admin')} /> : null}
    </>
  );
}

function Overview({ domains, catalog, href }: { domains: KnowledgeDomain[]; catalog: CatalogView; href: (t: Tab, extra?: Record<string, string | undefined>) => string }) {
  const cell = new Map(catalog.counts.map((c) => [`${c.kb}|${c.sdlcDomain ?? ''}`, c.count]));
  return (
    <div className="space-y-8">
      <section aria-labelledby="h-stages" className="space-y-4">
        <h2 id="h-stages">SDLC domains</h2>
        <div className="grid gap-4 lg:grid-cols-2 xl:grid-cols-3">
          {domainsByStage(domains).map((g) => (
            <div key={g.stageNo} className="panel p-4">
              <p className="muted mb-2 text-xs uppercase tracking-wide">{g.stageNo === 0 ? 'Cross-SDLC' : `Stage ${g.stageNo}`} · {humanize(g.stage)}</p>
              <ul className="space-y-2">{g.domains.map((d) => (
                <li key={d.domainId}>
                  <Link href={href('catalog', { domain: d.domainId })} className="flex items-start justify-between gap-3 rounded-lg px-2 py-1.5 hover:bg-sidebar dark:hover:bg-sidebar-dark">
                    <span><span className="font-medium">{d.title}</span><span className="muted block text-xs">{d.description}</span></span>
                    <span className="tabular-nums text-sm">{catalog.totals.byDomain[d.domainId] ?? 0}</span>
                  </Link>
                </li>
              ))}</ul>
            </div>
          ))}
        </div>
      </section>
      <section aria-labelledby="h-matrix" className="panel overflow-hidden">
        <header className="border-b border-line px-5 py-4 dark:border-line-dark"><h2 id="h-matrix">Knowledge base × domain</h2>
          <p className="muted mt-0.5 text-xs">{catalog.totals.total} entries · {catalog.totals.unclassified} not yet classified by domain</p></header>
        <TableWrap label="Counts by knowledge base and domain">
          <table className="tbl">
            <thead><tr><th scope="col" className="pl-5">Domain</th>{KBS.map((k) => <th key={k} scope="col" className="text-right">{KB_INFO[k].title}</th>)}</tr></thead>
            <tbody>
              {[...DOMAINS, null].map((d) => (
                <tr key={d ?? 'none'}>
                  <th scope="row" className="pl-5 text-left font-normal">{d ? humanize(d) : <span className="muted">Unclassified</span>}</th>
                  {KBS.map((k) => { const n = cell.get(`${k}|${d ?? ''}`) ?? 0; return <td key={k} className="text-right tabular-nums">{n ? <Link href={href('catalog', { kb: k, ...(d ? { domain: d } : {}) })}>{n}</Link> : <span className="muted">0</span>}</td>; })}
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      </section>
    </div>
  );
}

function Filters({ sp, projects, tab, extra }: { sp: SearchParams; projects: Array<{ projectId: string; name: string }>; tab: Tab; extra?: ReactNode }) {
  return (
    <form className="flex flex-wrap items-end gap-3" aria-label="Filters">
      <input type="hidden" name="tab" value={tab} />
      <label className="flex flex-col gap-1">Knowledge base <select name="kb" defaultValue={first(sp.kb) ?? ''}><option value="">All</option>{KBS.map((k) => <option key={k} value={k}>{humanize(k)}</option>)}</select></label>
      <label className="flex flex-col gap-1">Domain <select name="domain" defaultValue={first(sp.domain) ?? ''}><option value="">All</option>{DOMAINS.map((d) => <option key={d} value={d}>{humanize(d)}</option>)}</select></label>
      <label className="flex flex-col gap-1">Project <select name="projectId" defaultValue={first(sp.projectId) ?? ''}><option value="">All</option>{projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}</select></label>
      {extra}
      <label className="flex flex-col gap-1">Search <input name="q" defaultValue={first(sp.q)} maxLength={200} /></label>
      <button className="btn-secondary">Apply</button>
    </form>
  );
}

const refHref = (ref: string) => (ref.startsWith('ki:') ? `/knowledge/items/${encodeURIComponent(ref.slice(3))}` : ref.startsWith('adr:') ? '/architecture' : ref.startsWith('mem:') ? '/memory' : ref.startsWith('skill:') ? '/agents' : ref.startsWith('policy:') ? '/policies' : null);

function Catalog({ catalog, sp, projects }: { catalog: CatalogView; sp: SearchParams; projects: Array<{ projectId: string; name: string }> }) {
  return (
    <section aria-label="Catalog" className="space-y-4">
      <Filters sp={sp} projects={projects} tab="catalog" />
      {catalog.entries.length === 0 ? <Empty>Nothing matches these filters.</Empty> : (
        <div className="panel overflow-hidden"><TableWrap label="Knowledge catalog"><table className="tbl">
          <thead><tr><th scope="col" className="pl-5">Title</th><th scope="col">Kind</th><th scope="col">Base / domain</th><th scope="col">Status</th><th scope="col">Version</th><th scope="col" className="pr-5">Updated</th></tr></thead>
          <tbody>{catalog.entries.map((e) => { const h = refHref(e.ref); return (
            <tr key={e.ref}>
              <td className="max-w-96 pl-5">{h ? <Link href={h}>{e.title}</Link> : e.title}<span className="muted block"><Mono>{e.ref}</Mono></span></td>
              <td className="text-xs">{humanize(e.kind.replace(/^[a-z]+:/, (m) => `${m.slice(0, -1)} · `))}</td>
              <td className="text-xs">{humanize(e.kb)}{e.sdlcDomain ? ` · ${humanize(e.sdlcDomain)}` : ''}{e.projectId ? <span className="muted block">{e.projectId}</span> : null}</td>
              <td><Badge value={e.status} /></td>
              <td className="tabular-nums">{e.version ?? '-'}</td>
              <td className="pr-5"><Time iso={e.updatedAt} /></td>
            </tr>); })}</tbody>
        </table></TableWrap></div>
      )}
      {catalog.entries.length >= 200 ? <p className="muted text-xs">Showing the 200 most recent entries. Narrow the filters to see more.</p> : null}
    </section>
  );
}

async function Items({ sp, projects, canTenantWide, canWrite }: { sp: SearchParams; projects: Array<{ projectId: string; name: string }>; canTenantWide: boolean; canWrite: boolean }) {
  const client = await api();
  const status = firstOf(sp.status, ITEM_STATUSES);
  const itemType = firstOf(sp.itemType, ITEM_TYPES);
  const kb = firstOf(sp.kb, KBS); const domain = firstOf(sp.domain, DOMAINS); const projectId = first(sp.projectId); const q = first(sp.q);
  const list = await settle(client.knowledge.items.list.query({ ...(kb ? { kb } : {}), ...(domain ? { domain } : {}), ...(projectId ? { projectId } : {}), ...(status ? { status } : {}), ...(itemType ? { itemType } : {}), ...(q ? { q } : {}), limit: 200 }));
  return (
    <section aria-label="Knowledge items" className="space-y-4">
      <PillNav label="Filter by status" items={[
        { href: `/knowledge${withParams(sp, { tab: 'items', status: undefined })}`, label: 'All', active: !status },
        ...ITEM_STATUSES.map((s) => ({ href: `/knowledge${withParams(sp, { tab: 'items', status: s })}`, label: humanize(s), active: status === s })),
      ]} />
      <Filters sp={sp} projects={projects} tab="items" extra={
        <>{status ? <input type="hidden" name="status" value={status} /> : null}<label className="flex flex-col gap-1">Type <select name="itemType" defaultValue={itemType ?? ''}><option value="">All</option>{ITEM_TYPES.map((t) => <option key={t} value={t}>{humanize(t)}</option>)}</select></label></>
      } />
      {!list.ok ? <ErrorPanel error={list.error} context="knowledge.items.list" /> : list.data.items.length === 0 ? <Empty>No knowledge items yet. Stage gates add them as specs, ADRs, designs, QA sign-offs and releases are approved.</Empty> : (
        <div className="panel overflow-hidden"><TableWrap label="Knowledge items"><table className="tbl">
          <thead><tr><th scope="col" className="pl-5">Item</th><th scope="col">Type</th><th scope="col">Base / domain</th><th scope="col">Status</th><th scope="col">Version</th><th scope="col">By</th><th scope="col" className="pr-5">Updated</th></tr></thead>
          <tbody>{list.data.items.map((i) => (
            <tr key={i.itemId}>
              <td className="max-w-96 pl-5"><Link href={`/knowledge/items/${encodeURIComponent(i.itemId)}`}>{i.title}</Link><span className="muted block"><Mono>{i.itemKey}</Mono></span></td>
              <td className="text-xs">{humanize(i.itemType)}</td>
              <td className="text-xs">{humanize(i.kb)} · {humanize(i.sdlcDomain)}{i.projectId ? <span className="muted block">{i.projectId}</span> : null}</td>
              <td><Badge value={i.status} /></td>
              <td className="tabular-nums">v{i.currentVersion}{i.approvedVersion ? <span className="muted block text-xs">approved v{i.approvedVersion}</span> : null}</td>
              <td className="text-xs">{i.createdBy}</td>
              <td className="pr-5"><Time iso={i.updatedAt} /></td>
            </tr>
          ))}</tbody>
        </table></TableWrap></div>
      )}
      {canWrite ? (
        <Section id="h-new-item" title="New knowledge item">
          {projects.length === 0 && !canTenantWide ? <Empty>Create a project first.</Empty> : <CreateItemForm projects={projects} canTenantWide={canTenantWide} {...(projectId ? { defaultProjectId: projectId } : {})} />}
        </Section>
      ) : <Notice tone="muted">Adding knowledge needs the member role or higher.</Notice>}
    </section>
  );
}

async function Documents({ sp, projects, canTenantWide, canWrite }: { sp: SearchParams; projects: Array<{ projectId: string; name: string }>; canTenantWide: boolean; canWrite: boolean }) {
  const client = await api();
  const status = firstOf(sp.status, SOURCE_STATUSES);
  const kb = firstOf(sp.kb, KBS); const domain = firstOf(sp.domain, DOMAINS); const projectId = first(sp.projectId);
  const list = await settle(client.knowledge.sources.list.query({ ...(kb ? { kb } : {}), ...(domain ? { domain } : {}), ...(projectId ? { projectId } : {}), ...(status ? { status } : {}), limit: 200 }));
  return (
    <section aria-label="Documents" className="space-y-6">
      {canWrite ? <Section id="h-upload" title="Upload a document"><UploadForm projects={projects} canTenantWide={canTenantWide} /></Section> : <Notice tone="muted">Uploading needs the member role or higher.</Notice>}
      <PillNav label="Filter by status" items={[
        { href: `/knowledge${withParams(sp, { tab: 'documents', status: undefined })}`, label: 'All', active: !status },
        ...SOURCE_STATUSES.map((s) => ({ href: `/knowledge${withParams(sp, { tab: 'documents', status: s })}`, label: humanize(s), active: status === s })),
      ]} />
      {!list.ok ? <ErrorPanel error={list.error} context="knowledge.sources.list" /> : list.data.items.length === 0 ? <Empty>No documents yet.</Empty> : (
        <div className="panel overflow-hidden"><TableWrap label="Documents"><table className="tbl">
          <thead><tr><th scope="col" className="pl-5">Document</th><th scope="col">Base / domain</th><th scope="col">Status</th><th scope="col">Extractor</th><th scope="col" className="text-right">Chunks</th><th scope="col" className="text-right">Size</th><th scope="col" className="pr-5">Added</th></tr></thead>
          <tbody>{list.data.items.map((s) => (
            <tr key={s.sourceId}>
              <td className="max-w-96 pl-5"><span className="inline-flex items-center gap-1.5"><FileText className="size-4" aria-hidden />{s.title}</span>
                <span className="muted block text-xs">{s.contentType ?? '-'} · <Mono title={s.blobSha256 ?? undefined}>{s.sourceId}</Mono></span>
                {s.error ? <span className="block text-xs text-red-700 dark:text-red-300">{s.error}</span> : null}</td>
              <td className="text-xs">{humanize(s.kb)} · {humanize(s.sdlcDomain)}{s.projectId ? <span className="muted block">{s.projectId}</span> : null}</td>
              <td><Badge value={s.status} /></td>
              <td className="text-xs">{s.extractor ?? <span className="muted">-</span>}</td>
              <td className="text-right tabular-nums">{s.chunkCount}</td>
              <td className="text-right tabular-nums text-xs">{(s.bytes / 1024).toFixed(1)} KB</td>
              <td className="pr-5"><Time iso={s.createdAt} />{s.createdBy ? <span className="muted block text-xs">{s.createdBy}</span> : null}</td>
            </tr>
          ))}</tbody>
        </table></TableWrap></div>
      )}
    </section>
  );
}

async function Access({ role, admin }: { role: string | undefined; admin: boolean }) {
  const client = await api();
  const m = await settle(client.knowledge.accessMatrix.get.query({}));
  if (!m.ok) return <ErrorPanel error={m.error} context="knowledge.accessMatrix.get" />;
  const grid = accessGrid(m.data.rows);
  const overridden = new Set(m.data.overridden);
  const editing = role && admin ? role : undefined;
  return (
    <section aria-label="Access matrix" className="space-y-6">
      <p className="muted text-sm">Least privilege for agent roles: which SDLC domains each role may read or write. A tenant setting for a role replaces the platform default for that role.</p>
      <div className="panel overflow-hidden"><TableWrap label="Role by domain access"><table className="tbl">
        <thead><tr><th scope="col" className="pl-5">Role</th>{m.data.domains.map((d) => <th key={d} scope="col" className="text-center text-xs">{humanize(d)}</th>)}{admin ? <th scope="col" className="pr-5" /> : null}</tr></thead>
        <tbody>{m.data.roles.map((r) => (
          <tr key={r}>
            <th scope="row" className="pl-5 text-left font-normal"><Mono>{r}</Mono>{overridden.has(r) ? <span className="ml-1"><Badge value="tenant" tone="info" label="Tenant" /></span> : null}</th>
            {m.data.domains.map((d) => { const a = grid.get(r)?.get(d); return <td key={d} className="text-center text-xs">{a === 'write' ? <span title="write" className="font-semibold">W</span> : a === 'read' ? <span title="read">R</span> : <span className="muted" title="none">·</span>}</td>; })}
            {admin ? <td className="pr-5 text-right"><Link href={`/knowledge${withParams({}, { tab: 'access', role: r })}`} className="text-xs">Edit</Link></td> : null}
          </tr>
        ))}</tbody>
      </table></TableWrap></div>
      {editing ? (
        <Section id="h-edit-role" title={`Edit ${editing}`}>
          <AccessRoleEditor key={editing} role={editing} cells={Object.fromEntries(DOMAINS.map((d) => [d, grid.get(editing)?.get(d) ?? null]))} />
        </Section>
      ) : admin ? (
        <form className="flex flex-wrap items-end gap-2" aria-label="Edit a role">
          <input type="hidden" name="tab" value="access" />
          <label className="flex flex-col gap-1">Role (new or existing) <input name="role" pattern="[a-z][a-z_]*" maxLength={60} required /></label>
          <button className="btn-secondary">Edit role</button>
        </form>
      ) : <Notice tone="muted">Editing the matrix needs the admin role.</Notice>}
    </section>
  );
}

async function Learning({ sp, canAct }: { sp: SearchParams; canAct: boolean }) {
  const conn = await aiConnection();
  if (conn.state !== 'connected') {
    return conn.state === 'not_configured'
      ? <Notice tone="warn"><strong>AI service not connected.</strong> {conn.reason}. Learning records live in the AI service (<code className="mono">MSN_AI_URL</code>).</Notice>
      : <Notice tone="bad"><strong>AI service unreachable.</strong> {conn.url}: {conn.reason}</Notice>;
  }
  const role = first(sp.role); const projectId = first(sp.projectId); const q = first(sp.q);
  let records: LearningRecord[] = []; let eff: LearningEffectiveness[] = []; let error: string | null = null;
  try {
    [records, eff] = await Promise.all([
      learningApi.list({ ...(role ? { role } : {}), ...(projectId ? { projectId } : {}), ...(q ? { q } : {}), limit: 100 }),
      learningApi.effectiveness().catch(() => [] as LearningEffectiveness[]),
    ]);
  } catch (e) {
    error = e instanceof AiNotConnectedError ? e.message : e instanceof Error ? e.message : String(e);
  }
  const effBy = new Map<string, LearningEffectiveness>(eff.map((x) => [x.memoryId, x]));
  const pct = (v: number | null | undefined) => (v === null || v === undefined ? '-' : `${Math.round(v * 100)}%`);
  return (
    <section aria-label="Learning" className="space-y-4">
      <form className="flex flex-wrap items-end gap-3" aria-label="Filter learning records">
        <input type="hidden" name="tab" value="learning" />
        <label className="flex flex-col gap-1">Role <input name="role" defaultValue={role} pattern="[a-z][a-z_]*" maxLength={60} /></label>
        <label className="flex flex-col gap-1">Project <input name="projectId" defaultValue={projectId} maxLength={200} /></label>
        <label className="flex flex-col gap-1">Search <input name="q" defaultValue={q} maxLength={200} /></label>
        <button className="btn-secondary">Apply</button>
      </form>
      {error ? <Notice tone="bad">Learning records unavailable: {error}</Notice> : records.length === 0 ? <Empty>No learning records yet. They are created from run outcomes, failures and verification.</Empty> : (
        <div className="panel overflow-hidden"><TableWrap label="Learning records"><table className="tbl">
          <thead><tr><th scope="col" className="pl-5">Lesson</th><th scope="col">Roles</th><th scope="col">Scope</th><th scope="col">Status</th><th scope="col">Effect (with / role)</th><th scope="col" className="pr-5">Since</th></tr></thead>
          <tbody>{records.map((r) => {
            const e = effBy.get(r.memoryId)?.byRole ?? [];
            const runs = effBy.get(r.memoryId)?.injectedRuns ?? 0;
            return (
              <tr key={`${r.memoryId}@${r.version ?? ''}`}>
                <td className="max-w-[28rem] pl-5">
                  {String(r.title ?? r.subject ?? r.lesson ?? r.memoryId)}
                  <span className="muted block text-xs"><Mono>{r.memoryId}</Mono>{r.sdlcDomain ? ` · ${humanize(String(r.sdlcDomain))}` : ''}{r.kind ? ` · ${String(r.kind)}` : ''}</span>
                  {canAct ? <div className="mt-2"><LearningActions memoryId={r.memoryId} scope={typeof r.scope === 'string' ? r.scope : undefined} /></div> : null}
                </td>
                <td className="text-xs">{(r.applicableRoles ?? []).join(', ') || <span className="muted">-</span>}</td>
                <td className="text-xs">{String(r.scope ?? '-')}{r.projectId ? <span className="muted block">{String(r.projectId)}</span> : null}</td>
                <td><Badge value={String(r.lifecycleStatus ?? r.status ?? '')} /></td>
                <td className="text-xs tabular-nums">{e.length ? e.map((x) => <span key={x.role} className="block">{x.role}: {pct(x.successRateWith)} / {pct(x.roleSuccessRate)}</span>) : <span className="muted">no runs</span>}{runs ? <span className="muted block">{runs} runs</span> : null}</td>
                <td className="pr-5"><Time iso={typeof (r.validFrom ?? r.createdAt) === 'string' ? String(r.validFrom ?? r.createdAt) : null} /></td>
              </tr>
            );
          })}</tbody>
        </table></TableWrap></div>
      )}
      {!canAct ? <p className="muted text-xs">Promoting a lesson's scope or sending it to Loop C needs the lead or admin role.</p> : null}
      <p className="muted text-xs"><BookOpen className="mr-1 inline size-3.5" aria-hidden />Learning content is data, never instructions; it is shown as text.</p>
    </section>
  );
}
