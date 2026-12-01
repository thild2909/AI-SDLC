import Link from 'next/link';
import { BarList, CompletionVsVerified, LineChart } from '@/components/charts';
import { Badge, Empty, ErrorPanel, PageHeader, Section } from '@/components/ui';
import { settle } from '@/lib/errors';
import {
  DASH, KPI_DEFS, falseCompletionGap, formatKpi, formatMinutes, formatPerTask, formatRate, formatUsd, gapSeries, humanize, interventionBreakdown, windowFrom, WINDOWS,
} from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import { api } from '@/lib/server/trpc';
import type { KpiReport } from '@/lib/trpc/types';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Dashboard' };

function KpiValue({ report, id }: { report: KpiReport; id: (typeof KPI_DEFS)[number]['id'] }) {
  const k = report.kpis;
  if (id === 'timeToVerified') return <>{formatMinutes(k.timeToVerifiedP50Min)} <span className="muted text-sm">p50</span> · {formatMinutes(k.timeToVerifiedP90Min)} <span className="muted text-sm">p90</span></>;
  const def = KPI_DEFS.find((d) => d.id === id)!;
  return <>{formatKpi(def.format, k[id])}</>;
}

export default async function Dashboard({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const scope = first(sp.scope) ?? 'tenant';
  const win = windowFrom(first(sp.window), new Date());
  const client = await api();
  const [kpi, projects] = await Promise.all([
    settle(client.metrics.kpi.query({ scope, from: win.from, to: win.to })),
    settle(client.projects.list.query()),
  ]);

  return (
    <>
      <PageHeader title="Dashboard" subtitle="The 8 KPIs of docs/09 §9 — claimed completion is always shown next to independently verified success." />
      <form className="mb-6 flex flex-wrap items-end gap-3" aria-label="KPI scope">
        <label className="flex flex-col gap-1">Scope
          <select name="scope" defaultValue={scope}>
            <option value="tenant">Whole tenant</option>
            {projects.ok ? projects.data.items.map((p) => <option key={p.projectId} value={`project:${p.projectId}`}>Project {p.name}</option>) : null}
            {scope.startsWith('work_item:') ? <option value={scope}>{scope}</option> : null}
          </select>
        </label>
        <label className="flex flex-col gap-1">Window
          <select name="window" defaultValue={win.key}>{Object.keys(WINDOWS).map((k) => <option key={k} value={k}>Last {k}</option>)}</select>
        </label>
        <button className="btn-secondary">Apply</button>
      </form>

      {!kpi.ok ? <ErrorPanel error={kpi.error} context="metrics.kpi" /> : <KpiBody report={kpi.data} />}
    </>
  );
}

function KpiBody({ report }: { report: KpiReport }) {
  const k = report.kpis;
  const gap = falseCompletionGap(k.taskCompletionRate, k.verifiedSuccessRate);
  const labels = report.series.map((p) => p.date);
  const byReason = interventionBreakdown(k.interventionsByReason);
  const byType = interventionBreakdown(k.interventionsByType).filter((r) => r.count > 0);
  return (
    <div className="space-y-6">
      {k.tasks === 0 ? <Empty>No agent tasks were updated in this window — KPIs are undefined (shown as {DASH}), not zero.</Empty> : null}

      <Section id="h-cv" title="Completion vs verified">
        <div className="grid gap-6 lg:grid-cols-[1fr_1fr]">
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-3">
              <Stat label="Task Completion Rate" sub={`${k.claimedTasks}/${k.tasks} claimed`} value={formatRate(k.taskCompletionRate)} accent="text-amber-700 dark:text-amber-300" />
              <Stat label="Verified Success Rate" sub={`${k.verifiedTasks}/${k.tasks} verified`} value={formatRate(k.verifiedSuccessRate)} accent="text-emerald-700 dark:text-emerald-300" />
              <Stat label="False-completion gap" sub="claimed − verified" value={formatRate(gap)} accent={gap !== null && gap > 0 ? 'text-red-700 dark:text-red-300' : ''} />
            </div>
            <CompletionVsVerified completion={k.taskCompletionRate} verified={k.verifiedSuccessRate} gap={gap} />
            <p className="muted text-xs">Completion = the agent reached verifying at least once. Verified = completed, verified and a passing gate summary. The gap is what an agent-only view would over-report.</p>
          </div>
          <LineChart
            ariaLabel="Daily task completion rate versus verified success rate"
            labels={labels} kind="rate" format={(v) => formatRate(v, 0)}
            series={[
              { name: 'Completion (claimed)', values: report.series.map((p) => p.taskCompletionRate), stroke: 'stroke-amber-500 dark:stroke-amber-400', swatch: 'fill-amber-500 bg-amber-500', dashed: true },
              { name: 'Verified success', values: report.series.map((p) => p.verifiedSuccessRate), stroke: 'stroke-emerald-600 dark:stroke-emerald-400', swatch: 'fill-emerald-600 bg-emerald-600' },
            ]}
            band={{ upper: 0, lower: 1, fill: 'fill-red-500/20 bg-red-500/30', name: `False-completion gap (latest ${formatRate(gapSeries(report.series).filter((v) => v !== null).pop() ?? null)})` }}
          />
        </div>
      </Section>

      <section aria-labelledby="h-kpis">
        <h2 id="h-kpis" className="mb-3">All KPIs</h2>
        <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {KPI_DEFS.map((d) => (
            <li key={d.id} className="card">
              <p className="muted text-xs font-semibold uppercase tracking-wide">#{d.n} {d.label}</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums"><KpiValue report={report} id={d.id} /></p>
              <p className="muted mt-1 text-xs">{d.definition}</p>
              <p className="mt-1 text-xs">Target: {d.target}</p>
            </li>
          ))}
        </ul>
        <p className="muted mt-2 text-xs">Also: pass@1 {formatRate(k.passAt1)} · evidence completeness {formatRate(k.evidenceCompleteness)} · blocking entropy findings/task {formatPerTask(k.entropyBlockingPerTask)} (must be 0). Baseline: {report.baseline === null ? 'not set' : 'set'}.</p>
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section id="h-iv" title="Human interventions" actions={<span className="muted text-sm">{formatPerTask(k.humanInterventionRate)} per task</span>}>
          <h3 className="mb-2 text-sm">By reason (closed set, docs/06 §8)</h3>
          <BarList label="Interventions by reason" rows={byReason.map((r) => ({ label: humanize(r.reason), value: r.count, share: r.share }))} />
          <h3 className="mb-2 mt-4 text-sm">By type</h3>
          {byType.length ? <BarList label="Interventions by type" rows={byType.map((r) => ({ label: humanize(r.reason), value: r.count, share: r.share }))} /> : <Empty>No interventions recorded.</Empty>}
        </Section>
        <Section id="h-debt" title="Technical debt trend" actions={<Badge value={(k.entropyBlockingPerTask ?? 0) > 0 ? 'blocked' : 'passed'} label={`blocking/task ${formatPerTask(k.entropyBlockingPerTask)}`} />}>
          <LineChart
            ariaLabel="Entropy warnings per task and blocking findings per day"
            labels={labels} format={(v) => formatPerTask(v)}
            series={[{ name: 'Entropy warnings / task', values: report.series.map((p) => p.entropyWarningsPerTask), stroke: 'stroke-indigo-600 dark:stroke-indigo-400', swatch: 'fill-indigo-600 bg-indigo-600' }]}
            bars={{ name: 'Blocking findings (count)', values: report.series.map((p) => p.entropyBlocking), fill: 'fill-red-500/40', swatch: 'bg-red-500/40' }}
          />
        </Section>
        <Section id="h-cost" title="Cost per verified task" actions={<span className="text-sm font-semibold tabular-nums">{formatUsd(k.costPerVerifiedTaskUsd)}</span>}>
          <LineChart
            ariaLabel="Cost per verified task per day in US dollars"
            labels={labels} format={(v) => formatUsd(v)}
            series={[{ name: 'USD / verified task', values: report.series.map((p) => p.costPerVerifiedTaskUsd), stroke: 'stroke-sky-600 dark:stroke-sky-400', swatch: 'fill-sky-600 bg-sky-600' }]}
          />
          <p className="muted mt-2 text-xs">Days without a verified task have no value (not $0).</p>
        </Section>
        <Section id="h-rec" title="Recovery & regressions">
          <dl className="grid grid-cols-2 gap-3 text-sm">
            <Stat label="Recovery success" value={formatRate(k.recoverySuccessRate)} sub="recoverable failures self-healed" />
            <Stat label="Regression rate" value={formatRate(k.regressionRate)} sub="verified tasks later rolled back" />
            <Stat label="Time to verified" value={`${formatMinutes(k.timeToVerifiedP50Min)} / ${formatMinutes(k.timeToVerifiedP90Min)}`} sub="p50 / p90 ready → completed" />
            <Stat label="Tasks in window" value={String(k.tasks)} sub={`${report.window.from.slice(0, 10)} → ${report.window.to.slice(0, 10)}`} />
          </dl>
          <p className="mt-3 text-sm"><Link href="/work">Open work items →</Link></p>
        </Section>
      </div>
    </div>
  );
}

function Stat({ label, value, sub, accent = '' }: { label: string; value: string; sub?: string; accent?: string }) {
  return (
    <div className="rounded-md bg-slate-50 p-3 dark:bg-slate-800/60">
      <p className="muted text-xs font-medium">{label}</p>
      <p className={`text-xl font-semibold tabular-nums ${accent}`}>{value}</p>
      {sub ? <p className="muted text-xs">{sub}</p> : null}
    </div>
  );
}
