import Link from 'next/link';
import { BarList, LineChart } from '@/components/charts';
import { ActivateVersion, ChangeActions, PreviewTask, RoutingChangeForm } from '@/components/context-models/actions';
import { TemplateEditor } from '@/components/context-models/template-editor';
import { Badge, DataBlock, Empty, ErrorPanel, KeyValues, Mono, Notice, PageHeader, Section, TableWrap, Time } from '@/components/ui';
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

export default async function ContextModels({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const tab = parseTab(first(sp.tab));
  const [client, session] = await Promise.all([api(), getSession()]);
  return (
    <>
      <PageHeader title="Context & Models" subtitle="What each agent receives (versioned context templates, inspected per build) and which models serve it (registry, routing, usage and cost)." />
      <nav role="tablist" aria-label="Context & Models sections" className="mb-6 flex flex-wrap gap-1 border-b border-zinc-200 dark:border-zinc-800">
        {CM_TABS.map((t) => (
          <Link key={t.id} role="tab" aria-selected={tab === t.id} href={`/context-models${withParams({}, { tab: t.id })}`}
            className={`rounded-t-md px-3 py-2 text-sm no-underline ${tab === t.id ? 'border-b-2 border-brand-600 font-semibold' : 'muted hover:no-underline'}`}>{t.label}</Link>
        ))}
      </nav>
      <div role="tabpanel" className="space-y-6">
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
  return (
    <div className="grid gap-6 xl:grid-cols-[18rem_1fr]">
      <Section id="h-tpl-list" title="Templates">
        {list.data.items.length === 0 ? <Empty>No context templates.</Empty> : (
          <ul className="space-y-1 text-sm" aria-label="Context templates">
            {list.data.items.map((t) => (
              <li key={t.templateId}>
                <Link href={`/context-models${withParams({}, { tab: 'templates', template: t.templateId })}`} aria-current={t.templateId === id ? 'page' : undefined}
                  className={`block rounded px-2 py-1 no-underline ${t.templateId === id ? 'bg-zinc-100 font-semibold dark:bg-zinc-800' : ''}`}>
                  <span className="mono">{t.templateId}</span>
                  <span className="muted block text-xs">v{t.activeVersion ?? '—'} · {t.activeSource}{t.tenantVersions ? ` · ${t.tenantVersions} tenant version(s)` : ''}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {detail && !detail.ok ? <ErrorPanel error={detail.error} context="contextModels.templates.get" /> : detail?.ok ? (
        <div className="space-y-6">
          <Section id="h-tpl" title={`${detail.data.templateId} — v${detail.data.selected.version} (${detail.data.selected.source}, ${detail.data.selected.status})`}>
            <TemplateEditor key={`${detail.data.templateId}@${detail.data.selected.version}`} doc={detail.data.selected.doc as unknown as EditorTemplate} canEdit={lead} />
          </Section>
          <Section id="h-tpl-versions" title="Versions">
            <TableWrap label="Template versions">
              <table className="tbl">
                <thead><tr><th scope="col">Version</th><th scope="col">Source</th><th scope="col">Status</th><th scope="col">Note</th><th scope="col">By</th><th scope="col">Actions</th></tr></thead>
                <tbody>{detail.data.versions.map((v, i, all) => (
                  <tr key={`${v.source}-${v.version}`}>
                    <td><Link href={`/context-models${withParams({}, { tab: 'templates', template: detail.data.templateId, version: String(v.version) })}`}>v{v.version}</Link></td>
                    <td>{v.source}</td>
                    <td><Badge value={v.status} tone={v.status === 'active' ? 'ok' : 'muted'} /></td>
                    <td className="text-xs">{v.changeNote}</td>
                    <td className="text-xs">{v.createdBy}{v.createdAt ? <> · <Time iso={v.createdAt} /></> : null}</td>
                    <td className="space-x-2">
                      {all[i + 1] ? <Link className="text-sm" href={`/context-models${withParams({}, { tab: 'templates', template: detail.data.templateId, from: String(all[i + 1]!.version), to: String(v.version) })}`}>Diff vs v{all[i + 1]!.version}</Link> : null}
                      {lead && v.status !== 'active' ? <ActivateVersion templateId={detail.data.templateId} version={v.version} label={v.source === 'default' ? 'Revert to default' : 'Activate'} /> : null}
                    </td>
                  </tr>
                ))}</tbody>
              </table>
            </TableWrap>
          </Section>
          {diff ? (
            <Section id="h-tpl-diff" title={`Diff v${first(sp.from)} → v${first(sp.to)}`}>
              {!diff.ok ? <ErrorPanel error={diff.error} context="contextModels.templates.diff" /> : diff.data.changes.length === 0 ? <Empty>No differences.</Empty> : (
                <TableWrap label="Template diff"><table className="tbl">
                  <thead><tr><th scope="col">Field</th><th scope="col">From</th><th scope="col">To</th></tr></thead>
                  <tbody>{diff.data.changes.map((c) => <tr key={c.path}><td className="mono">{c.path}</td><td className="mono text-xs">{JSON.stringify(c.from)}</td><td className="mono text-xs">{JSON.stringify(c.to)}</td></tr>)}</tbody>
                </table></TableWrap>
              )}
            </Section>
          ) : null}
        </div>
      ) : <Empty>Select a template.</Empty>}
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
      <Section id="h-insp-pick" title="Pick a task">
        <form className="flex flex-wrap items-end gap-2" aria-label="Pick a task">
          <input type="hidden" name="tab" value="inspection" />
          <label className="flex flex-col gap-1 text-sm">Task
            <select name="task" defaultValue={taskId ?? ''}>
              <option value="">—</option>
              {tasks.ok ? tasks.data.items.map((t) => <option key={t.taskId} value={t.taskId}>{t.taskId}{t.title ? ` — ${t.title}` : ''}{t.manifests ? ` (${t.manifests})` : ''}</option>) : null}
            </select>
          </label>
          <button className="btn-secondary">Show</button>
          {taskId ? <PreviewTask taskId={taskId} canPreview={canWrite(session)} /> : null}
        </form>
        {!tasks.ok ? <div className="mt-3"><ErrorPanel error={tasks.error} context="contextModels.manifests.tasks" /></div> : null}
      </Section>
      {manifests && !manifests.ok ? <ErrorPanel error={manifests.error} context="contextModels.manifests.list" /> : manifests?.ok ? (
        <Section id="h-insp-builds" title={`Context builds for ${taskId}`}>
          {manifests.data.items.length === 0 ? <Empty>No context was built or previewed for this task yet.</Empty> : (
            <TableWrap label="Context manifests"><table className="tbl">
              <thead><tr><th scope="col">When</th><th scope="col">Kind</th><th scope="col">Template</th><th scope="col">Tokens</th><th scope="col">Items</th><th scope="col">Dropped</th><th scope="col">Run</th></tr></thead>
              <tbody>{manifests.data.items.map((x) => (
                <tr key={x.manifestId} aria-current={x.manifestId === manifestId ? 'true' : undefined}>
                  <td><Link href={`/context-models${withParams({}, { tab: 'inspection', task: taskId, manifest: x.manifestId })}`}><Time iso={x.createdAt} /></Link></td>
                  <td><Badge value={x.kind} tone={x.kind === 'build' ? 'info' : 'muted'} /></td>
                  <td className="mono text-xs">{x.templateId}@v{x.templateVersion} ({x.templateSource})</td>
                  <td className="tabular-nums">{formatTokens(x.tokensUsed)} / {formatTokens(x.tokenBudget)}</td>
                  <td className="tabular-nums">{x.includedCount}</td><td className="tabular-nums">{x.droppedCount}</td>
                  <td className="mono text-xs">{x.runId ?? '—'}</td>
                </tr>
              ))}</tbody>
            </table></TableWrap>
          )}
        </Section>
      ) : null}
      {m && !m.ok ? <ErrorPanel error={m.error} context="contextModels.manifests.get" /> : m?.ok ? (
        <>
          <Section id="h-insp-sum" title={`Manifest ${m.data.manifestId}`}>
            <KeyValues items={[
              ['Template', <Mono key="t">{m.data.templateId}@v{m.data.templateVersion} ({m.data.templateSource})</Mono>],
              ['Profile / budget', `${m.data.profile} · ${formatTokens(m.data.tokensUsed)} used of ${formatTokens(m.data.tokenBudget)} (reserve ${formatTokens(m.data.reserve)})`],
              ['Digest', <Mono key="d">{m.data.digest}</Mono>],
              ['Memory', m.data.memoryAbstained == null ? 'not queried' : m.data.memoryAbstained ? 'abstained' : 'retrieved'],
              ['Provider errors', m.data.providerErrors.length ? m.data.providerErrors.join('; ') : 'none'],
            ]} />
            <h3 className="mb-2 mt-4">Budget per source (used / budget)</h3>
            <BarList label="Tokens used per source" rows={sourceRows(m.data.sources)} format={(v) => formatTokens(v)} />
          </Section>
          <Section id="h-insp-items" title={`Injected (${m.data.items.length})`}>
            <Notice tone="muted">Previews are redacted (secrets / PII replaced) and truncated; the full content is never stored in a manifest.</Notice>
            <TableWrap label="Injected items"><table className="tbl mt-3">
              <thead><tr><th scope="col">Source</th><th scope="col">Item</th><th scope="col">Score</th><th scope="col">Tokens</th><th scope="col">Why</th><th scope="col">Preview</th></tr></thead>
              <tbody>{m.data.items.map((i) => (
                <tr key={`${i.slot}-${i.ref}`}>
                  <td>{SOURCE_LABELS[i.source] ?? i.source}<div className="muted text-xs">{i.slot} · {i.trust}{i.transform ? ` · ${i.transform}` : ''}</div></td>
                  <td className="mono text-xs break-all">{i.ref}</td>
                  <td className="tabular-nums">{i.score == null ? '—' : i.score.toFixed(2)}</td>
                  <td className="tabular-nums">{i.tokens}</td>
                  <td className="text-xs">{i.why}</td>
                  <td className="text-xs"><span className="italic">{i.preview}</span>{i.redactions ? <Badge value="redacted" tone="warn" label={`${i.redactions} redacted`} /> : null}</td>
                </tr>
              ))}</tbody>
            </table></TableWrap>
          </Section>
          <Section id="h-insp-drop" title={`Dropped (${m.data.dropped.length})`}>
            {m.data.dropped.length === 0 ? <Empty>Nothing was dropped.</Empty> : (
              <>
                <ul className="mb-3 flex flex-wrap gap-2 text-sm">{droppedByReason(m.data.dropped).map((d) => <li key={d.reason}><Badge value={d.reason} tone="warn" label={`${DROP_REASONS[d.reason] ?? humanize(d.reason)}: ${d.count}`} /></li>)}</ul>
                <TableWrap label="Dropped items"><table className="tbl">
                  <thead><tr><th scope="col">Source</th><th scope="col">Item</th><th scope="col">Reason</th><th scope="col">Tokens</th><th scope="col">Detail</th></tr></thead>
                  <tbody>{m.data.dropped.map((d, k) => <tr key={`${d.ref}-${k}`}><td>{SOURCE_LABELS[d.source] ?? d.source}</td><td className="mono text-xs break-all">{d.ref}</td><td>{DROP_REASONS[d.reason] ?? d.reason}</td><td className="tabular-nums">{d.tokens}</td><td className="text-xs">{d.detail ?? ''}</td></tr>)}</tbody>
                </table></TableWrap>
              </>
            )}
          </Section>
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
  return (
    <>
      {!reg.ok ? <ErrorPanel error={reg.error} context="contextModels.models.registry (model gateway)" /> : (
        <>
          <Section id="h-tiers" title="Routing tiers (effective for this tenant)">
            <TableWrap label="Tiers"><table className="tbl">
              <thead><tr><th scope="col">Tier</th><th scope="col">Models (policy order)</th><th scope="col">Plan: primary → fallbacks</th><th scope="col">Excluded</th></tr></thead>
              <tbody>{Object.entries(d?.effective_tiers ?? {}).map(([tier, p]) => (
                <tr key={tier}>
                  <td className="mono">{tier}{p.overridden ? <div><Badge value="override" tone="info" label="overridden" /></div> : null}</td>
                  <td className="mono text-xs">{p.models.join(' → ')}</td>
                  <td className="mono text-xs">{p.plan.length ? p.plan.join(' → ') : <span className="text-red-700 dark:text-red-300">{p.error ?? 'no routable deployment'}</span>}</td>
                  <td className="text-xs">{p.rejected.map((r) => <div key={r.deployment}><span className="mono">{r.deployment}</span>: {r.reason}</div>)}</td>
                </tr>
              ))}</tbody>
            </table></TableWrap>
          </Section>
          <Section id="h-deps" title={`Deployments (${d?.deployments?.length ?? 0})`}>
            <TableWrap label="Deployments"><table className="tbl">
              <thead><tr><th scope="col">Deployment</th><th scope="col">Model</th><th scope="col">Tiers</th><th scope="col">Data handling</th><th scope="col">Health</th><th scope="col">24h calls / errors</th><th scope="col">p50 / p90</th></tr></thead>
              <tbody>{(d?.deployments ?? []).map((x) => { const s = stats.get(x.id); return (
                <tr key={x.id}>
                  <td className="mono text-xs">{x.id}</td>
                  <td className="text-xs">{x.logical_model ?? '—'} <span className="muted">({x.mode})</span></td>
                  <td className="mono text-xs">{x.tiers.join(', ') || '—'}</td>
                  <td className="text-xs">{x.region ?? '—'} · posture {x.posture}{x.zdr ? ' · ZDR' : ''}</td>
                  <td><Badge value={x.health.status} tone={healthTone(x.health.status)} />{x.health.last_reason ? <div className="muted text-xs">{x.health.last_reason}</div> : null}</td>
                  <td className="tabular-nums">{s ? `${s.calls} / ${s.errors}` : '—'}</td>
                  <td className="tabular-nums">{s ? `${formatMs(s.p50_ms)} / ${formatMs(s.p90_ms)}` : '—'}</td>
                </tr>); })}</tbody>
            </table></TableWrap>
          </Section>
          <Section id="h-override" title={`Active routing override ${active ? `v${active.version}` : '(none — base policy)'}`}>
            {active ? <><p className="muted mb-2 text-sm">Applied by {active.applied_by} · <Time iso={active.created_at} /></p><DataBlock value={active.override} /></> : <Empty>The tenant uses the base Model Router policy.</Empty>}
            {admin ? <div className="mt-4"><RoutingChangeForm initial={JSON.stringify(active?.override ?? { tiers: {}, disabled_deployments: [] }, null, 2)} /></div>
              : <Notice tone="muted">Read-only — routing changes require the admin role; production changes also need an Inbox approval.</Notice>}
          </Section>
        </>
      )}
      <Section id="h-changes" title="Routing change requests">
        {!changes.ok ? <ErrorPanel error={changes.error} context="contextModels.models.changes" /> : changes.data.items.length === 0 ? <Empty>No routing changes requested.</Empty> : (
          <TableWrap label="Routing changes"><table className="tbl">
            <thead><tr><th scope="col">When</th><th scope="col">Env</th><th scope="col">Summary</th><th scope="col">Status</th><th scope="col">By</th><th scope="col">Result</th><th scope="col">Actions</th></tr></thead>
            <tbody>{changes.data.items.map((c) => (
              <tr key={c.changeId}>
                <td><Time iso={c.createdAt} /></td><td>{c.environment}</td><td className="text-sm">{c.summary}</td>
                <td><Badge value={c.status} />{c.inboxItemId && c.status === 'pending_approval' ? <div><Link href="/inbox" className="text-xs">Open in Inbox</Link></div> : null}</td>
                <td className="text-xs">{c.requestedBy}</td>
                <td className="text-xs">{c.appliedVersion ? `override v${c.appliedVersion}` : c.error ?? '—'}</td>
                <td>{admin ? <ChangeActions changeId={c.changeId} status={c.status} /> : null}</td>
              </tr>
            ))}</tbody>
          </table></TableWrap>
        )}
      </Section>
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
      <form className="flex flex-wrap items-end gap-3" aria-label="Usage window">
        <input type="hidden" name="tab" value="usage" />
        <label className="flex flex-col gap-1 text-sm">Window<select name="days" defaultValue={String(days)}>{WINDOWS.map((w) => <option key={w} value={w}>Last {w} days</option>)}</select></label>
        <label className="flex flex-col gap-1 text-sm">Project<select name="project" defaultValue={projectId ?? ''}><option value="">All projects</option>{projects.ok ? projects.data.items.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>) : null}</select></label>
        <button className="btn-secondary">Apply</button>
      </form>
      {!u.ok ? <ErrorPanel error={u.error} context="contextModels.usage" /> : u.data.totals.calls === 0 ? <Empty>No LLM calls were recorded in this window.</Empty> : (
        <>
          <section aria-label="Usage summary" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {([
              ['Spend', formatUsd(u.data.totals.costUsd)], ['Cost per verified task', formatUsd(u.data.costPerVerifiedTaskUsd)],
              ['Calls', `${u.data.totals.calls} · ${pct(u.data.totals.errorRate)} errors`], ['Latency p50 / p90', `${formatMs(u.data.totals.p50Ms)} / ${formatMs(u.data.totals.p90Ms)}`],
              ['Verified tasks', `${u.data.tasks.verifiedTasks} of ${u.data.tasks.tasksWithUsage} (${pct(u.data.tasks.verificationYield)})`], ['Avg verified task cost', formatUsd(u.data.avgVerifiedTaskCostUsd)],
              ['Cache hit rate', pct(u.data.totals.cacheHitRate)], ['Rate-limit hits', `${u.data.totals.rateLimited} (${pct(u.data.totals.rateLimitRate)})`],
            ] as const).map(([k, v]) => <div key={k} className="panel p-4"><p className="muted text-xs">{k}</p><p className="mt-1 text-lg font-semibold tabular-nums">{v}</p></div>)}
          </section>
          <Notice tone="muted">Cost per verified task = all task-attributed spend (failed attempts included) ÷ tasks whose verification status is verified. Unattributed spend: {formatUsd(u.data.tasks.unattributedSpendUsd)}.</Notice>
          <Section id="h-u-daily" title="Daily spend and latency">
            <LineChart labels={u.data.daily.map((x) => x.date)} format={(v) => formatUsd(v)} ariaLabel="Daily spend (USD)"
              series={[{ name: 'Spend (USD)', values: u.data.daily.map((x) => x.costUsd), stroke: 'stroke-indigo-600 dark:stroke-indigo-400', swatch: 'fill-indigo-600 bg-indigo-600' }]}
              bars={{ name: 'Errors', values: u.data.daily.map((x) => x.errors), fill: 'fill-red-500/30', swatch: 'bg-red-500/30' }} />
            <div className="mt-4">
              <LineChart labels={u.data.daily.map((x) => x.date)} format={(v) => formatMs(v)} ariaLabel="Daily latency p50 and p90"
                series={[
                  { name: 'p50', values: u.data.daily.map((x) => x.p50Ms), stroke: 'stroke-emerald-600 dark:stroke-emerald-400', swatch: 'fill-emerald-600 bg-emerald-600' },
                  { name: 'p90', values: u.data.daily.map((x) => x.p90Ms), stroke: 'stroke-amber-500', swatch: 'fill-amber-500 bg-amber-500', dashed: true },
                ]} band={{ upper: 1, lower: 0, fill: 'fill-amber-500/10', name: 'p50–p90' }} />
            </div>
          </Section>
          <div className="grid gap-6 xl:grid-cols-3">
            <Section id="h-u-model" title="Spend per model"><BarList label="Spend per model" rows={spendRows(u.data.byModel)} format={(v) => formatUsd(v)} /></Section>
            <Section id="h-u-agent" title="Spend per agent"><BarList label="Spend per agent" rows={spendRows(u.data.byAgent)} format={(v) => formatUsd(v)} /></Section>
            <Section id="h-u-project" title="Spend per project"><BarList label="Spend per project" rows={spendRows(u.data.byProject)} format={(v) => formatUsd(v)} /></Section>
          </div>
          <div className="grid gap-6 xl:grid-cols-2">
            <Section id="h-u-lat" title="Latency and errors per model">
              <TableWrap label="Latency per model"><table className="tbl">
                <thead><tr><th scope="col">Model</th><th scope="col">Calls</th><th scope="col">Error rate</th><th scope="col">p50</th><th scope="col">p90</th></tr></thead>
                <tbody>{u.data.byModel.map((x) => <tr key={x.key}><td className="mono text-xs">{x.key}</td><td className="tabular-nums">{x.calls}</td><td className="tabular-nums">{pct(x.errorRate)}</td><td className="tabular-nums">{formatMs(x.p50Ms)}</td><td className="tabular-nums">{formatMs(x.p90Ms)}</td></tr>)}</tbody>
              </table></TableWrap>
            </Section>
            <Section id="h-u-err" title="Error classes">
              {u.data.errorClasses.length === 0 ? <Empty>No errors.</Empty> : <BarList label="Errors by class" rows={u.data.errorClasses.map((e) => ({ label: humanize(e.key), value: e.count, share: e.share }))} />}
            </Section>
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
  return (
    <>
      <Section id="h-mcp" title={`MCP servers (${t.data.mcpServers.length})`}>
        {t.data.mcpServers.length === 0 ? <Empty>No MCP servers are registered with the tool gateway.</Empty> : (
          <TableWrap label="MCP servers"><table className="tbl">
            <thead><tr><th scope="col">Server</th><th scope="col">Tools</th><th scope="col">Health</th><th scope="col">Last check</th><th scope="col">Error</th></tr></thead>
            <tbody>{t.data.mcpServers.map((s) => <tr key={s.backend}><td className="mono">{s.server}</td><td className="tabular-nums">{s.tools}</td><td><Badge value={s.status} tone={healthTone(s.status)} /></td><td><Time iso={s.checkedAt} /></td><td className="mono text-xs">{s.errorCode ?? '—'}</td></tr>)}</tbody>
          </table></TableWrap>
        )}
      </Section>
      <Section id="h-tools" title={`Tool registry (${t.data.tools.length})`}>
        <TableWrap label="Tools"><table className="tbl">
          <thead><tr><th scope="col">Capability</th><th scope="col">Toolset</th><th scope="col">Side effect / risk</th><th scope="col">Backends (health)</th></tr></thead>
          <tbody>{t.data.tools.map((x) => (
            <tr key={x.toolId}>
              <td><span className="mono">{x.capability}</span><div className="muted text-xs">{x.summary}</div></td>
              <td>{x.toolset}</td><td className="text-xs">{x.sideEffectClass} · {x.riskLevel}</td>
              <td className="space-y-1">{x.backends.map((b) => <div key={b.backend} className="text-xs"><span className="mono">{b.backend}</span> <Badge value={b.status} tone={healthTone(b.status)} />{b.errorCode ? <span className="muted"> {b.errorCode}</span> : null}</div>)}</td>
            </tr>
          ))}</tbody>
        </table></TableWrap>
      </Section>
    </>
  );
}
