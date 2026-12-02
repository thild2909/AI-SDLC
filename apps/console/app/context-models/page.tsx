import { ArrowRight, Boxes, CircleDollarSign, Cpu, Gauge, Layers, Plug, Route, Timer, Wrench } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { BarList, LineChart } from '@/components/charts';
import { ActivateVersion, ChangeActions, PreviewTask, RoutingChangeForm } from '@/components/context-models/actions';
import { TemplateEditor } from '@/components/context-models/template-editor';
import { AgentAvatar } from '@/components/issues/agent';
import { Badge, DataBlock, Empty, ErrorPanel, Mono, Notice, PageHeader, Panel, PillNav, StatTile, TabNav, Time } from '@/components/ui';
import { canWrite, hasRole, isAdmin } from '@/lib/auth';
import {
  CM_TABS, DROP_REASONS, droppedByReason, formatMs, formatTokens, healthTone, parseTab, pct, SOURCE_LABELS, sourceRows, spendRows, type EditorTemplate,
} from '@/lib/context-models';
import { settle } from '@/lib/errors';
import { formatUsd, humanize } from '@/lib/format';
import { first, withParams, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api, type ServerApi } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Context & Models' };

type Session = Awaited<ReturnType<typeof getSession>>;
const ico = (I: typeof Cpu) => <I className="size-[18px]" strokeWidth={1.75} aria-hidden />;
const url = (patch: Record<string, string | undefined>) => `/context-models${withParams({}, patch)}`;
/** Tables inside a flush Panel scroll horizontally on their own. */
const Scroll = ({ label, children }: { label: string; children: ReactNode }) => <div className="overflow-x-auto" role="region" aria-label={label} tabIndex={0}>{children}</div>;

/** `architect.default` → { role: 'Architect', variant: 'default' }. */
const templateName = (id: string) => {
  const [role = id, ...rest] = id.split('.');
  return { role: role.length <= 3 ? role.toUpperCase() : role.charAt(0).toUpperCase() + role.slice(1), variant: rest.join('.') || 'default' };
};

export default async function ContextModels({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const tab = parseTab(first(sp.tab));
  const [client, session] = await Promise.all([api(), getSession()]);
  return (
    <>
      <PageHeader title="Context & Models" subtitle="What each agent sees in its prompt, and which models answer it." />
      <TabNav label="Context & Models sections" items={CM_TABS.map((t) => ({ href: url({ tab: t.id === 'templates' ? undefined : t.id }), label: t.label, active: tab === t.id }))} />
      <div className="space-y-6">
        {tab === 'templates' ? <TemplatesTab client={client} sp={sp} session={session} /> : null}
        {tab === 'inspection' ? <InspectionTab client={client} sp={sp} session={session} /> : null}
        {tab === 'models' ? <ModelsTab client={client} session={session} /> : null}
        {tab === 'usage' ? <UsageTab client={client} sp={sp} /> : null}
        {tab === 'tools' ? <ToolsTab client={client} /> : null}
      </div>
    </>
  );
}

// ------------------------------------------------------------------ templates
async function TemplatesTab({ client, sp, session }: { client: ServerApi; sp: SearchParams; session: Session }) {
  const list = await settle(client.contextModels.templates.list.query({}));
  if (!list.ok) return <ErrorPanel error={list.error} context="contextModels.templates.list" />;
  const id = first(sp.template) ?? list.data.items[0]?.templateId;
  const version = Number(first(sp.version)) || undefined;
  const [detail, diff] = id ? await Promise.all([
    settle(client.contextModels.templates.get.query({ templateId: id, ...(version ? { version } : {}) })),
    first(sp.from) && first(sp.to) ? settle(client.contextModels.templates.diff.query({ templateId: id, from: Number(first(sp.from)), to: Number(first(sp.to)) })) : Promise.resolve(null),
  ]) : [null, null];
  const lead = hasRole(session, 'lead', 'admin', 'platform-admin');

  // Group templates by agent role for the side list.
  const groups = new Map<string, typeof list.data.items>();
  for (const t of list.data.items) { const r = templateName(t.templateId).role; groups.set(r, [...(groups.get(r) ?? []), t]); }

  return (
    <div className="grid gap-6 lg:grid-cols-[232px_minmax(0,1fr)]">
      <nav aria-label="Context templates" className="lg:sticky lg:top-0 lg:self-start">
        <p className="mb-2 flex items-center justify-between px-1 text-caption font-medium text-zinc-500 dark:text-zinc-400">Templates<span className="tabular-nums">{list.data.items.length}</span></p>
        {list.data.items.length === 0 ? <Empty>No context templates.</Empty> : (
          <div className="scroll-thin space-y-3 lg:max-h-[calc(100dvh-13rem)] lg:overflow-y-auto lg:pr-1">
            {[...groups.entries()].map(([role, items]) => (
              <div key={role}>
                <p className="mb-1 px-1 text-caption text-zinc-500 dark:text-zinc-400">{role}</p>
                <ul className="space-y-1.5">
                  {items.map((t) => {
                    const on = t.templateId === id;
                    const roleId = t.templateId.split('.')[0];
                    return (
                      <li key={t.templateId}>
                        <Link href={url({ template: t.templateId })} aria-current={on ? 'page' : undefined} title={t.templateId}
                          className={`block rounded-lg border px-2.5 py-2 text-ink no-underline transition-colors hover:no-underline dark:text-zinc-100 ${on
                            ? 'border-brand-400 bg-canvas shadow-card ring-2 ring-brand-500/20 dark:border-brand-500 dark:bg-canvas-dark'
                            : 'border-line bg-canvas hover:border-zinc-300 dark:border-line-dark dark:bg-canvas-dark dark:hover:border-zinc-600'}`}>
                          <span className="flex items-center gap-2">
                            <AgentAvatar role={roleId} size="sm" />
                            <span className="min-w-0 flex-1 truncate text-label font-medium">{templateName(t.templateId).variant}</span>
                          </span>
                          <span className="mt-0.5 flex items-center gap-1 pl-7 text-caption text-zinc-500 dark:text-zinc-400">
                            <span aria-hidden className="text-faint dark:text-faint-dark">↳</span>v{t.activeVersion ?? '-'} active{t.tenantVersions ? <span className="text-brand-700 dark:text-brand-300"> · edited</span> : null}
                          </span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </nav>

      {detail && !detail.ok ? <ErrorPanel error={detail.error} context="contextModels.templates.get" /> : detail?.ok ? (() => {
        const d = detail.data;
        const n = templateName(d.templateId);
        return (
          <div className="min-w-0 space-y-5">
            <header className="flex flex-wrap items-center gap-3">
              <AgentAvatar role={d.templateId.split('.')[0]} size="md" />
              <div className="min-w-0 flex-1">
                <h2 className="truncate text-title font-semibold tracking-tight">{(d.selected.doc as unknown as EditorTemplate).title || `${n.role} · ${n.variant}`}</h2>
                <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-caption text-zinc-500 dark:text-zinc-400">
                  <span>{n.role} agent</span><span aria-hidden>·</span><Mono>{d.templateId}</Mono>
                </p>
              </div>
              <span className="flex flex-wrap items-center gap-1.5">
                <Badge value={d.selected.status} tone={d.selected.status === 'active' ? 'ok' : 'muted'} label={`v${d.selected.version} · ${humanize(d.selected.status)}`} />
                <Badge value={d.selected.source} tone="muted" label={d.selected.source === 'default' ? 'Platform default' : 'Edited by tenant'} />
              </span>
            </header>

            <TemplateEditor key={`${d.templateId}@${d.selected.version}`} doc={d.selected.doc as unknown as EditorTemplate} canEdit={lead} />

            <Panel id="h-tpl-versions" title="Version history" description="Every save is a new version. Only one is active at a time." flush>
              <ol className="divide-y divide-line dark:divide-line-dark">
                {d.versions.map((v, i, all) => {
                  const prev = all[i + 1];
                  const viewing = v.version === d.selected.version && v.source === d.selected.source;
                  return (
                    <li key={`${v.source}-${v.version}`} className={`flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 transition-colors ${viewing ? 'bg-brand-600/[0.04] dark:bg-brand-400/[0.06]' : 'hover:bg-hover/50 dark:hover:bg-hover-dark/50'}`}>
                      <Link href={url({ template: d.templateId, version: String(v.version) })} className="w-12 shrink-0 font-medium tabular-nums text-ink no-underline hover:underline dark:text-zinc-100">v{v.version}</Link>
                      <div className="min-w-0 flex-1 basis-56">
                        <p className="flex flex-wrap items-center gap-1.5 text-label">
                          {v.status === 'active' ? <Badge value="active" label="Active" /> : null}
                          <span className="muted text-xs">{v.source === 'default' ? 'Platform default' : 'Tenant'}</span>
                          {viewing ? <span className="muted text-xs">· viewing</span> : null}
                        </p>
                        <p className="mt-0.5 truncate text-label">{v.changeNote || <span className="muted">No note</span>}</p>
                        <p className="text-caption text-zinc-500 dark:text-zinc-400">{v.createdBy}{v.createdAt ? <> · <Time iso={v.createdAt} /></> : null}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {prev ? <Link className="btn-ghost text-xs" href={url({ template: d.templateId, from: String(prev.version), to: String(v.version) })}>Compare with v{prev.version}</Link> : null}
                        {lead && v.status !== 'active' ? <ActivateVersion templateId={d.templateId} version={v.version} label={v.source === 'default' ? 'Revert to default' : 'Activate'} /> : null}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </Panel>

            {diff ? (
              <Panel id="h-tpl-diff" title={`Changes from v${first(sp.from)} to v${first(sp.to)}`} flush
                actions={<Link href={url({ template: d.templateId })} className="btn-ghost text-xs">Close</Link>}>
                {!diff.ok ? <div className="p-5"><ErrorPanel error={diff.error} context="contextModels.templates.diff" /></div> : diff.data.changes.length === 0 ? <div className="p-5"><Empty>No differences.</Empty></div> : (
                  <Scroll label="Template diff"><table className="tbl">
                    <thead><tr><th scope="col">Field</th><th scope="col">Before</th><th scope="col">After</th></tr></thead>
                    <tbody>{diff.data.changes.map((c) => (
                      <tr key={c.path}>
                        <td className="mono">{c.path}</td>
                        <td><span className="mono rounded bg-red-50 px-1 text-red-900 dark:bg-red-950/50 dark:text-red-200">{JSON.stringify(c.from)}</span></td>
                        <td><span className="mono rounded bg-emerald-50 px-1 text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">{JSON.stringify(c.to)}</span></td>
                      </tr>
                    ))}</tbody>
                  </table></Scroll>
                )}
              </Panel>
            ) : null}
          </div>
        );
      })() : <Empty>Select a template.</Empty>}
    </div>
  );
}

// ------------------------------------------------------------------ inspection
async function InspectionTab({ client, sp, session }: { client: ServerApi; sp: SearchParams; session: Session }) {
  const taskId = first(sp.task);
  const [tasks, manifests] = await Promise.all([
    settle(client.contextModels.manifests.tasks.query()),
    taskId ? settle(client.contextModels.manifests.list.query({ taskId, limit: 50 })) : Promise.resolve(null),
  ]);
  const manifestId = first(sp.manifest) ?? (manifests?.ok ? manifests.data.items[0]?.manifestId : undefined);
  const m = manifestId ? await settle(client.contextModels.manifests.get.query({ id: manifestId })) : null;
  return (
    <>
      <Panel id="h-insp-pick" title="Pick a task" description="See exactly what an agent received for a task: what was included, what was left out and why.">
        <form className="flex flex-wrap items-end gap-2" aria-label="Pick a task">
          <input type="hidden" name="tab" value="inspection" />
          <label className="flex min-w-64 flex-1 flex-col gap-1 text-sm">Task
            <select name="task" defaultValue={taskId ?? ''}>
              <option value="">Choose a task…</option>
              {tasks.ok ? tasks.data.items.map((t) => <option key={t.taskId} value={t.taskId}>{t.title ? `${t.title} (${t.taskId})` : t.taskId}{t.manifests ? ` · ${t.manifests} builds` : ''}</option>) : null}
            </select>
          </label>
          <button className="btn-secondary">Show</button>
          {taskId ? <PreviewTask taskId={taskId} canPreview={canWrite(session)} /> : null}
        </form>
        {!tasks.ok ? <div className="mt-3"><ErrorPanel error={tasks.error} context="contextModels.manifests.tasks" /></div> : null}
      </Panel>

      {manifests && !manifests.ok ? <ErrorPanel error={manifests.error} context="contextModels.manifests.list" /> : manifests?.ok ? (
        <Panel id="h-insp-builds" title="Context builds" description={<>For task <Mono>{taskId}</Mono>. Pick one to inspect it.</>} flush>
          {manifests.data.items.length === 0 ? <div className="p-5"><Empty>No context was built for this task yet.</Empty></div> : (
            <Scroll label="Context manifests"><table className="tbl">
              <thead><tr><th scope="col">When</th><th scope="col">Kind</th><th scope="col">Template</th><th scope="col">Tokens used</th><th scope="col">Included</th><th scope="col">Dropped</th></tr></thead>
              <tbody>{manifests.data.items.map((x) => (
                <tr key={x.manifestId} className={x.manifestId === manifestId ? 'bg-hover dark:bg-hover-dark' : ''}>
                  <td><Link href={url({ tab: 'inspection', task: taskId, manifest: x.manifestId })} aria-current={x.manifestId === manifestId ? 'true' : undefined}><Time iso={x.createdAt} /></Link></td>
                  <td><Badge value={x.kind} tone={x.kind === 'build' ? 'info' : 'muted'} /></td>
                  <td className="mono">{x.templateId} v{x.templateVersion}</td>
                  <td className="tabular-nums">{formatTokens(x.tokensUsed)} <span className="muted">/ {formatTokens(x.tokenBudget)}</span></td>
                  <td className="tabular-nums">{x.includedCount}</td><td className="tabular-nums">{x.droppedCount}</td>
                </tr>
              ))}</tbody>
            </table></Scroll>
          )}
        </Panel>
      ) : null}

      {m && !m.ok ? <ErrorPanel error={m.error} context="contextModels.manifests.get" /> : m?.ok ? (
        <>
          <section aria-label="Build summary" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <StatTile icon={ico(Gauge)} label="Tokens used" value={formatTokens(m.data.tokensUsed)} hint={`of ${formatTokens(m.data.tokenBudget)} · reserve ${formatTokens(m.data.reserve)}`} />
            <StatTile icon={ico(Layers)} label="Included" value={m.data.items.length} hint={`${m.data.dropped.length} dropped`} />
            <StatTile icon={ico(Boxes)} label="Template" value={`v${m.data.templateVersion}`} hint={`${m.data.templateId} · ${m.data.profile}`} />
            <StatTile icon={ico(Cpu)} label="Memory" value={m.data.memoryAbstained == null ? 'Not used' : m.data.memoryAbstained ? 'Abstained' : 'Used'}
              hint={m.data.providerErrors.length ? `${m.data.providerErrors.length} provider errors` : 'No provider errors'} />
          </section>
          {m.data.providerErrors.length ? <Notice tone="warn">Provider errors: {m.data.providerErrors.join('; ')}</Notice> : null}

          <Panel id="h-insp-budget" title="Budget per source" description="Tokens used by each source, against its share of the budget.">
            <BarList label="Tokens used per source" rows={sourceRows(m.data.sources)} format={(v) => formatTokens(v)} />
          </Panel>

          <Panel id="h-insp-items" title={`Included (${m.data.items.length})`} description="Previews are redacted and shortened. Full content is never stored." flush>
            <Scroll label="Injected items"><table className="tbl">
              <thead><tr><th scope="col">Source</th><th scope="col">Item</th><th scope="col">Score</th><th scope="col">Tokens</th><th scope="col">Why it was included</th><th scope="col">Preview</th></tr></thead>
              <tbody>{m.data.items.map((i) => (
                <tr key={`${i.slot}-${i.ref}`}>
                  <td className="whitespace-nowrap">{SOURCE_LABELS[i.source] ?? i.source}<div className="muted text-xs">{i.trust}{i.transform ? ` · ${i.transform}` : ''}</div></td>
                  <td className="mono break-all">{i.ref}</td>
                  <td className="tabular-nums">{i.score == null ? '-' : i.score.toFixed(2)}</td>
                  <td className="tabular-nums">{i.tokens}</td>
                  <td className="text-xs">{i.why}</td>
                  <td className="max-w-80 text-xs"><span className="muted italic">{i.preview}</span>{i.redactions ? <> <Badge value="redacted" tone="warn" label={`${i.redactions} redacted`} /></> : null}</td>
                </tr>
              ))}</tbody>
            </table></Scroll>
          </Panel>

          <Panel id="h-insp-drop" title={`Dropped (${m.data.dropped.length})`} description="Items that did not fit or did not qualify." flush>
            {m.data.dropped.length === 0 ? <div className="p-5"><Empty>Nothing was dropped.</Empty></div> : (
              <>
                <ul className="flex flex-wrap gap-2 px-5 pt-4 text-sm">{droppedByReason(m.data.dropped).map((d) => <li key={d.reason}><Badge value={d.reason} tone="warn" label={`${DROP_REASONS[d.reason] ?? humanize(d.reason)}: ${d.count}`} /></li>)}</ul>
                <Scroll label="Dropped items"><table className="tbl mt-2">
                  <thead><tr><th scope="col">Source</th><th scope="col">Item</th><th scope="col">Reason</th><th scope="col">Tokens</th><th scope="col">Detail</th></tr></thead>
                  <tbody>{m.data.dropped.map((d, k) => <tr key={`${d.ref}-${k}`}><td className="whitespace-nowrap">{SOURCE_LABELS[d.source] ?? d.source}</td><td className="mono break-all">{d.ref}</td><td>{DROP_REASONS[d.reason] ?? d.reason}</td><td className="tabular-nums">{d.tokens}</td><td className="text-xs">{d.detail ?? ''}</td></tr>)}</tbody>
                </table></Scroll>
              </>
            )}
          </Panel>
          <p className="muted break-all text-xs">Manifest <Mono>{m.data.manifestId}</Mono> · digest <Mono>{m.data.digest.slice(0, 16)}</Mono></p>
        </>
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------ models
type Dep = { id: string; provider: string; model: string; logical_model: string | null; mode: string; region: string | null; zdr: boolean; posture: number; configured: boolean; tiers: string[]; health: { status: string; state: string; last_reason: string | null; open_until: string | null } };
type TierPlan = { mode: string; models: string[]; plan: string[]; error?: string; overridden: boolean; rejected: Array<{ deployment: string; reason: string }> };
type Stat = { deployment: string; calls: number; errors: number; p50_ms: number | null; p90_ms: number | null; cost_usd: number };

async function ModelsTab({ client, session }: { client: ServerApi; session: Session }) {
  const [reg, changes] = await Promise.all([settle(client.contextModels.models.registry.query()), settle(client.contextModels.models.changes.query())]);
  const admin = isAdmin(session);
  const d = reg.ok ? reg.data.deployments as { deployments?: Dep[]; effective_tiers?: Record<string, TierPlan>; stats?: Stat[]; override_version?: number } : null;
  const active = reg.ok ? (reg.data.routing as { active?: { version: number; override: unknown; applied_by: string; created_at: string } | null }).active ?? null : null;
  const stats = new Map((d?.stats ?? []).map((s) => [s.deployment, s]));
  const deps = d?.deployments ?? [];
  const tiers = Object.entries(d?.effective_tiers ?? {});
  const healthy = deps.filter((x) => healthTone(x.health.status) === 'ok').length;
  const pending = changes.ok ? changes.data.items.filter((c) => c.status === 'pending_approval').length : 0;
  return (
    <>
      {!reg.ok ? <ErrorPanel error={reg.error} context="contextModels.models.registry (model gateway)" /> : (
        <>
          <section aria-label="Models summary" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <StatTile icon={ico(Cpu)} label="Deployments" value={deps.length} hint={`${healthy} healthy`} />
            <StatTile icon={ico(Route)} label="Routing tiers" value={tiers.length} hint={`${tiers.filter(([, p]) => !p.plan.length).length} without a route`} />
            <StatTile icon={ico(Layers)} label="Routing override" value={active ? `v${active.version}` : 'None'} hint={active ? `by ${active.applied_by}` : 'Base routing policy'} />
            <StatTile icon={ico(Timer)} label="Pending changes" value={changes.ok ? pending : '-'} hint="Waiting for approval" />
          </section>

          <Panel id="h-tiers" title="Routing tiers" description="Which model answers each tier, and the fallbacks if it fails.">
            {tiers.length === 0 ? <Empty>No routing tiers.</Empty> : (
              <ul className="grid gap-3 lg:grid-cols-2">
                {tiers.map(([tier, p]) => (
                  <li key={tier} className="rounded-xl border border-line p-4 dark:border-line-dark">
                    <p className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold">{tier}</span>
                      {p.overridden ? <Badge value="override" tone="info" label="Overridden" /> : null}
                      <span className="muted text-xs">{p.mode}</span>
                    </p>
                    {p.plan.length ? (
                      <ol className="mt-3 flex flex-wrap items-center gap-1.5" aria-label={`${tier} routing plan`}>
                        {p.plan.map((dep, i) => (
                          <li key={dep} className="flex items-center gap-1.5">
                            {i > 0 ? <ArrowRight className="size-3.5 text-zinc-400" aria-hidden /> : null}
                            <span className={`rounded-full px-2.5 py-1 font-mono text-xs ${i === 0 ? 'bg-ink text-white dark:bg-white dark:text-ink' : 'bg-bubble dark:bg-bubble-dark'}`}>{dep}</span>
                          </li>
                        ))}
                      </ol>
                    ) : <p className="mt-3 text-sm text-red-700 dark:text-red-300">{p.error ?? 'No model can serve this tier.'}</p>}
                    {p.rejected.length ? (
                      <details className="mt-3 text-xs"><summary className="muted cursor-pointer">{p.rejected.length} excluded</summary>
                        <ul className="mt-1 space-y-0.5">{p.rejected.map((r) => <li key={r.deployment}><span className="mono">{r.deployment}</span>: {r.reason}</li>)}</ul>
                      </details>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel id="h-deps" title="Deployments" description="Model endpoints the gateway can call, with health and the last 24 hours of traffic." flush>
            {deps.length === 0 ? <div className="p-5"><Empty>No deployments registered.</Empty></div> : (
              <Scroll label="Deployments"><table className="tbl">
                <thead><tr><th scope="col">Deployment</th><th scope="col">Health</th><th scope="col">Tiers</th><th scope="col">Region</th><th scope="col" className="text-right">Calls (24h)</th><th scope="col" className="text-right">Errors</th><th scope="col" className="text-right">p50 / p90</th></tr></thead>
                <tbody>{deps.map((x) => { const s = stats.get(x.id); return (
                  <tr key={x.id}>
                    <td><span className="font-medium">{x.logical_model ?? x.model}</span><div className="mono muted">{x.id} · {x.mode}</div></td>
                    <td><Badge value={x.health.status} tone={healthTone(x.health.status)} />{x.health.last_reason ? <div className="muted mt-0.5 max-w-56 text-xs">{x.health.last_reason}</div> : null}</td>
                    <td className="mono">{x.tiers.join(', ') || '-'}</td>
                    <td className="text-xs">{x.region ?? '-'}{x.zdr ? <span className="muted"> · zero data retention</span> : null}</td>
                    <td className="text-right tabular-nums">{s ? s.calls : '-'}</td>
                    <td className="text-right tabular-nums">{s ? s.errors : '-'}</td>
                    <td className="whitespace-nowrap text-right tabular-nums">{s ? `${formatMs(s.p50_ms)} / ${formatMs(s.p90_ms)}` : '-'}</td>
                  </tr>); })}</tbody>
              </table></Scroll>
            )}
          </Panel>

          <Panel id="h-override" title="Routing override" description={active ? <>Version {active.version}, applied by {active.applied_by} · <Time iso={active.created_at} /></> : 'None. The tenant uses the base routing policy.'}>
            {active ? <DataBlock value={active.override} /> : null}
            {admin ? (
              <details className={`group ${active ? 'mt-4' : ''}`}>
                <summary className="btn-secondary cursor-pointer list-none">Request a change</summary>
                <div className="mt-4"><RoutingChangeForm initial={JSON.stringify(active?.override ?? { tiers: {}, disabled_deployments: [] }, null, 2)} /></div>
              </details>
            ) : <Notice tone="muted">Read-only. Routing changes need the admin role, and production changes also need an approval.</Notice>}
          </Panel>
        </>
      )}
      <Panel id="h-changes" title="Change requests" description="Routing changes and their approval status." flush>
        {!changes.ok ? <div className="p-5"><ErrorPanel error={changes.error} context="contextModels.models.changes" /></div> : changes.data.items.length === 0 ? <div className="p-5"><Empty>No routing changes requested.</Empty></div> : (
          <Scroll label="Routing changes"><table className="tbl">
            <thead><tr><th scope="col">When</th><th scope="col">Change</th><th scope="col">Status</th><th scope="col">Result</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{changes.data.items.map((c) => (
              <tr key={c.changeId}>
                <td className="whitespace-nowrap"><Time iso={c.createdAt} /></td>
                <td><span className="text-sm">{c.summary}</span><div className="muted text-xs">{c.environment} · by {c.requestedBy}</div></td>
                <td><Badge value={c.status} />{c.inboxItemId && c.status === 'pending_approval' ? <div><Link href="/inbox" className="text-xs">Open in Inbox</Link></div> : null}</td>
                <td className="text-xs">{c.appliedVersion ? `Override v${c.appliedVersion}` : c.error ?? '-'}</td>
                <td className="text-right">{admin ? <ChangeActions changeId={c.changeId} status={c.status} /> : null}</td>
              </tr>
            ))}</tbody>
          </table></Scroll>
        )}
      </Panel>
    </>
  );
}

// ------------------------------------------------------------------ usage
const WINDOWS = [7, 14, 30, 90] as const;
async function UsageTab({ client, sp }: { client: ServerApi; sp: SearchParams }) {
  const days = WINDOWS.find((w) => String(w) === first(sp.days)) ?? 14;
  const projectId = first(sp.project);
  const [u, projects] = await Promise.all([settle(client.contextModels.usage.query({ days, ...(projectId ? { projectId } : {}) })), settle(client.projects.list.query())]);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <PillNav label="Time window" items={WINDOWS.map((w) => ({ href: url({ tab: 'usage', days: String(w), project: projectId }), label: `${w} days`, active: w === days }))} />
        <form className="flex items-center gap-2" aria-label="Project filter">
          <input type="hidden" name="tab" value="usage" /><input type="hidden" name="days" value={days} />
          <label className="sr-only" htmlFor="usage-project">Project</label>
          <select id="usage-project" name="project" defaultValue={projectId ?? ''}><option value="">All projects</option>{projects.ok ? projects.data.items.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>) : null}</select>
          <button className="btn-secondary">Apply</button>
        </form>
      </div>
      {!u.ok ? <ErrorPanel error={u.error} context="contextModels.usage" /> : u.data.totals.calls === 0 ? <Empty>No model calls in the last {days} days.</Empty> : (
        <>
          <section aria-label="Usage summary" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <StatTile icon={ico(CircleDollarSign)} label="Spend" value={formatUsd(u.data.totals.costUsd)} hint={`${formatUsd(u.data.tasks.unattributedSpendUsd)} not tied to a task`} />
            <StatTile icon={ico(Gauge)} label="Cost per verified task" value={formatUsd(u.data.costPerVerifiedTaskUsd)} hint={`avg ${formatUsd(u.data.avgVerifiedTaskCostUsd)} · ${u.data.tasks.verifiedTasks} of ${u.data.tasks.tasksWithUsage} verified`} />
            <StatTile icon={ico(Cpu)} label="Calls" value={u.data.totals.calls} hint={`${pct(u.data.totals.errorRate)} errors · ${u.data.totals.rateLimited} rate limited`} />
            <StatTile icon={ico(Timer)} label="Latency p50" value={formatMs(u.data.totals.p50Ms)} hint={`p90 ${formatMs(u.data.totals.p90Ms)} · cache hit ${pct(u.data.totals.cacheHitRate)}`} />
          </section>
          <p className="muted text-xs">Cost per verified task counts all task spend, failed attempts included, divided by verified tasks.</p>

          <div className="grid gap-6 xl:grid-cols-2">
            <Panel id="h-u-spend" title="Daily spend" description="Spend per day, with errors as bars.">
              <LineChart labels={u.data.daily.map((x) => x.date)} format={(v) => formatUsd(v)} ariaLabel="Daily spend (USD)"
                series={[{ name: 'Spend (USD)', values: u.data.daily.map((x) => x.costUsd), stroke: 'stroke-indigo-600 dark:stroke-indigo-400', swatch: 'fill-indigo-600 bg-indigo-600' }]}
                bars={{ name: 'Errors', values: u.data.daily.map((x) => x.errors), fill: 'fill-red-500/30', swatch: 'bg-red-500/30' }} />
            </Panel>
            <Panel id="h-u-lat-chart" title="Daily latency" description="Median (p50) and slow calls (p90).">
              <LineChart labels={u.data.daily.map((x) => x.date)} format={(v) => formatMs(v)} ariaLabel="Daily latency p50 and p90"
                series={[
                  { name: 'p50', values: u.data.daily.map((x) => x.p50Ms), stroke: 'stroke-emerald-600 dark:stroke-emerald-400', swatch: 'fill-emerald-600 bg-emerald-600' },
                  { name: 'p90', values: u.data.daily.map((x) => x.p90Ms), stroke: 'stroke-amber-500', swatch: 'fill-amber-500 bg-amber-500', dashed: true },
                ]} band={{ upper: 1, lower: 0, fill: 'fill-amber-500/10', name: 'p50 to p90' }} />
            </Panel>
          </div>
          <div className="grid gap-6 xl:grid-cols-3">
            <Panel id="h-u-model" title="By model"><BarList label="Spend per model" rows={spendRows(u.data.byModel)} format={(v) => formatUsd(v)} /></Panel>
            <Panel id="h-u-agent" title="By agent"><BarList label="Spend per agent" rows={spendRows(u.data.byAgent)} format={(v) => formatUsd(v)} /></Panel>
            <Panel id="h-u-project" title="By project"><BarList label="Spend per project" rows={spendRows(u.data.byProject)} format={(v) => formatUsd(v)} /></Panel>
          </div>
          <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <Panel id="h-u-lat" title="Models" description="Calls, error rate and latency per model." flush>
              <Scroll label="Latency per model"><table className="tbl">
                <thead><tr><th scope="col">Model</th><th scope="col" className="text-right">Calls</th><th scope="col" className="text-right">Errors</th><th scope="col" className="text-right">p50</th><th scope="col" className="text-right">p90</th></tr></thead>
                <tbody>{u.data.byModel.map((x) => <tr key={x.key}><td className="mono">{x.key}</td><td className="text-right tabular-nums">{x.calls}</td><td className="text-right tabular-nums">{pct(x.errorRate)}</td><td className="text-right tabular-nums">{formatMs(x.p50Ms)}</td><td className="text-right tabular-nums">{formatMs(x.p90Ms)}</td></tr>)}</tbody>
              </table></Scroll>
            </Panel>
            <Panel id="h-u-err" title="Errors by type">
              {u.data.errorClasses.length === 0 ? <Empty>No errors.</Empty> : <BarList label="Errors by class" rows={u.data.errorClasses.map((e) => ({ label: humanize(e.key), value: e.count, share: e.share }))} />}
            </Panel>
          </div>
        </>
      )}
    </>
  );
}

// ------------------------------------------------------------------ tools
async function ToolsTab({ client }: { client: ServerApi }) {
  const t = await settle(client.contextModels.tools.query());
  if (!t.ok) return <ErrorPanel error={t.error} context="contextModels.tools (tool gateway)" />;
  const backends = t.data.tools.flatMap((x) => x.backends);
  const unhealthy = backends.filter((b) => healthTone(b.status) !== 'ok').length;
  const mcpDown = t.data.mcpServers.filter((s) => healthTone(s.status) !== 'ok').length;
  return (
    <>
      <section aria-label="Tools summary" className="grid gap-3 sm:grid-cols-3">
        <StatTile icon={ico(Wrench)} label="Tools" value={t.data.tools.length} hint={`${new Set(t.data.tools.map((x) => x.toolset)).size} toolsets`} />
        <StatTile icon={ico(Plug)} label="MCP servers" value={t.data.mcpServers.length} hint={mcpDown ? `${mcpDown} not healthy` : 'All healthy'} />
        <StatTile icon={ico(Boxes)} label="Backends" value={backends.length} hint={unhealthy ? `${unhealthy} not healthy` : 'All healthy'} />
      </section>
      <Panel id="h-mcp" title="MCP servers" description="External tool servers connected through the tool gateway." flush>
        {t.data.mcpServers.length === 0 ? <div className="p-5"><Empty>No MCP servers registered.</Empty></div> : (
          <Scroll label="MCP servers"><table className="tbl">
            <thead><tr><th scope="col">Server</th><th scope="col">Health</th><th scope="col" className="text-right">Tools</th><th scope="col">Last check</th><th scope="col">Error</th></tr></thead>
            <tbody>{t.data.mcpServers.map((s) => <tr key={s.backend}><td className="font-medium">{s.server}</td><td><Badge value={s.status} tone={healthTone(s.status)} /></td><td className="text-right tabular-nums">{s.tools}</td><td><Time iso={s.checkedAt} /></td><td className="mono">{s.errorCode ?? '-'}</td></tr>)}</tbody>
          </table></Scroll>
        )}
      </Panel>
      <Panel id="h-tools" title="Tool registry" description="What agents can call, how risky each tool is, and where it runs." flush>
        <Scroll label="Tools"><table className="tbl">
          <thead><tr><th scope="col">Tool</th><th scope="col">Toolset</th><th scope="col">Risk</th><th scope="col">Backends</th></tr></thead>
          <tbody>{t.data.tools.map((x) => (
            <tr key={x.toolId}>
              <td><span className="mono font-medium">{x.capability}</span><div className="muted max-w-md text-xs">{x.summary}</div></td>
              <td className="whitespace-nowrap">{x.toolset}</td>
              <td className="whitespace-nowrap text-xs"><span className="mono">{x.sideEffectClass}</span> · {x.riskLevel}</td>
              <td className="space-y-1">{x.backends.map((b) => <div key={b.backend} className="flex flex-wrap items-center gap-1.5 text-xs"><Badge value={b.status} tone={healthTone(b.status)} /><span className="mono">{b.backend}</span>{b.errorCode ? <span className="muted">{b.errorCode}</span> : null}</div>)}</td>
            </tr>
          ))}</tbody>
        </table></Scroll>
      </Panel>
    </>
  );
}
