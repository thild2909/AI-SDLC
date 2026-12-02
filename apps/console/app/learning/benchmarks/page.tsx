import Link from 'next/link';
import { AiConnectionNotice } from '@/components/learning/connection';
import { Badge, BackLink, Empty, ErrorPanel, KeyValues, Mono, Notice, Panel, TableWrap, Time } from '@/components/ui';
import { describeError } from '@/lib/errors';
import { KPI_COLUMNS, formatKpi, gateLabel, kpiDelta, normalizeReportSummary, reportTasks, type BenchmarkSummary } from '@/lib/learning';
import { first, type SearchParams } from '@/lib/params';
import { aiConnection } from '@/lib/server/ai';
import { BENCHMARK_REPORT_PATHS, benchmarkApi } from '@/lib/server/knowledge';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Benchmark reports' };

const MAIN_KPIS = KPI_COLUMNS.slice(0, 5);
const ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

function Unavailable() {
  return (
    <Notice tone="warn">
      <strong>No benchmark reports API.</strong> This AI service build does not serve benchmark reports yet (tried {BENCHMARK_REPORT_PATHS.map((p, i) => <span key={p}>{i ? ', ' : ''}<code className="mono">{p}</code></span>)}).
      Reports are still written to <code className="mono">evaluation.benchmark_reports</code> by the benchmark runner.
    </Notice>
  );
}

/**
 * Benchmark reports (msn_ai.evaluation: report.json per run, KPIs per docs/05 §2): list, one report with its per-task
 * results, and a side-by-side KPI comparison of two reports (`?a=&b=`). Held-out and simulated runs are labelled:
 * only a held-out, non-simulated run can justify a Loop C adoption.
 */
export default async function BenchmarksPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const conn = await aiConnection();
  if (conn.state !== 'connected') return <AiConnectionNotice conn={conn} what="Benchmark reports" />;
  const id = first(sp.id); const a = first(sp.a); const b = first(sp.b);
  if (a && b && ID_RE.test(a) && ID_RE.test(b)) return <Compare a={a} b={b} />;
  if (id && ID_RE.test(id)) return <ReportDetail id={id} />;
  return <ReportList config={first(sp.config)} />;
}

function RunFlags({ r }: { r: BenchmarkSummary }) {
  const g = gateLabel(r.gateExitCode);
  return <span className="flex flex-wrap gap-1"><Badge value={g.label} tone={g.tone} />{r.heldout ? <Badge value="held-out" tone="info" /> : null}{r.simulated ? <Badge value="simulated" tone="warn" /> : null}</span>;
}

async function ReportList({ config }: { config: string | undefined }) {
  let rows: BenchmarkSummary[] | null;
  try { rows = await benchmarkApi.list({ ...(config ? { config } : {}), limit: 100 }); } catch (e) {
    return <ErrorPanel error={describeError(e)} context="AI benchmark reports API" />;
  }
  if (rows === null) return <Unavailable />;
  return (
    <form action="/learning/benchmarks" aria-label="Compare reports" className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs">Config <input name="config" defaultValue={config} maxLength={200} /></label>
        <button className="btn-secondary" formAction="/learning/benchmarks">Filter</button>
        <span className="muted ml-auto text-xs">Pick a baseline (A) and a candidate (B) to compare KPIs.</span>
        <button className="btn-secondary">Compare A → B</button>
      </div>
      <Panel id="h-reports" title="Reports" flush description="Newest first. Verified success counts only runs an independent grader verified (claimed completion is not success).">
        {rows.length === 0 ? <div className="p-5"><Empty>No benchmark reports{config ? ` for ${config}` : ''} yet.</Empty></div> : (
          <TableWrap label="Benchmark reports"><table className="tbl">
            <thead><tr><th scope="col">A</th><th scope="col">B</th><th scope="col">Report</th><th scope="col">Run</th>{MAIN_KPIS.map((k) => <th key={k.key} scope="col" className="text-right">{k.label}</th>)}<th scope="col" className="text-right">Cost / verified</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.reportId}>
                <td><input type="radio" name="a" value={r.reportId} aria-label={`Baseline ${r.reportId}`} /></td>
                <td><input type="radio" name="b" value={r.reportId} aria-label={`Candidate ${r.reportId}`} /></td>
                <td className="max-w-[18rem]"><Link href={`/learning/benchmarks?id=${encodeURIComponent(r.reportId)}`}><Mono>{r.reportId}</Mono></Link><span className="muted block text-xs">{r.config ?? '-'}{r.revision ? ` · ${r.revision}` : ''}</span></td>
                <td className="text-xs"><RunFlags r={r} /><span className="muted mt-1 block"><Time iso={r.finishedAt ?? r.createdAt ?? r.startedAt} />{r.model ? ` · ${r.model}` : ''}</span></td>
                {MAIN_KPIS.map((k) => <td key={k.key} className="text-right tabular-nums">{formatKpi(r.kpis[k.key], k.kind)}</td>)}
                <td className="text-right tabular-nums">{formatKpi(r.kpis.costPerVerifiedTaskUsd, 'usd')}</td>
              </tr>
            ))}</tbody>
          </table></TableWrap>
        )}
      </Panel>
    </form>
  );
}

async function ReportDetail({ id }: { id: string }) {
  let raw: Record<string, unknown> | null;
  try { raw = await benchmarkApi.get(id); } catch (e) {
    return <ErrorPanel error={describeError(e)} context="AI benchmark reports API" />;
  }
  const back = <BackLink href="/learning/benchmarks" label="Benchmark reports" />;
  const r = normalizeReportSummary(raw);
  if (!raw || !r) return <>{back}<Empty>Report {id} not found (or this AI service has no benchmark reports API).</Empty></>;
  const tasks = reportTasks(raw);
  return (
    <div className="space-y-6">
      {back}
      <Panel id="h-rep" title={<Mono>{r.reportId}</Mono>} actions={<RunFlags r={r} />}>
        <KeyValues items={[
          ['Config', r.config ?? '-'], ['Revision', r.revision ?? '-'], ['Model', r.model ?? '-'], ['Trials per task', r.trials ?? '-'], ['Tasks', r.tasks ?? '-'],
          ['Started', <Time key="s" iso={r.startedAt} />], ['Finished', <Time key="f" iso={r.finishedAt} />], ['Cost', r.costUsd !== null ? `$${r.costUsd.toFixed(2)}` : '-'],
        ]} />
      </Panel>
      <Panel id="h-kpi" title="KPIs" flush>
        <TableWrap label="KPIs"><table className="tbl"><tbody>{KPI_COLUMNS.map((k) => <tr key={k.key}><th scope="row" className="font-normal">{k.label}</th><td className="text-right tabular-nums">{formatKpi(r.kpis[k.key], k.kind)}</td></tr>)}</tbody></table></TableWrap>
      </Panel>
      <Panel id="h-tasks" title="Per task" flush description="Verified / claimed out of trials. A claimed-but-unverified trial is a false completion.">
        {tasks.length === 0 ? <div className="p-5"><Empty>No per-task results in this report.</Empty></div> : (
          <TableWrap label="Per-task results"><table className="tbl">
            <thead><tr><th scope="col">Task</th><th scope="col">Category</th><th scope="col" className="text-right">Verified</th><th scope="col" className="text-right">Claimed</th><th scope="col" className="text-right">Interventions</th><th scope="col" className="text-right">Tool accuracy</th><th scope="col" className="text-right">Cost</th></tr></thead>
            <tbody>{tasks.map((t) => (
              <tr key={`${t.id}@${t.version ?? ''}`}>
                <td><Mono>{t.id}</Mono>{t.version !== null ? <span className="muted text-xs"> v{t.version}</span> : null}</td><td className="text-xs">{t.category}</td>
                <td className={`text-right tabular-nums ${t.verified < t.trials ? 'text-amber-700 dark:text-amber-300' : ''}`}>{t.verified}/{t.trials}</td>
                <td className="text-right tabular-nums">{t.claimed}/{t.trials}</td><td className="text-right tabular-nums">{t.interventions}</td>
                <td className="text-right tabular-nums">{formatKpi(t.toolCallAccuracy, 'rate')}</td><td className="text-right tabular-nums">{formatKpi(t.costUsd, 'usd')}</td>
              </tr>
            ))}</tbody>
          </table></TableWrap>
        )}
      </Panel>
    </div>
  );
}

async function Compare({ a, b }: { a: string; b: string }) {
  let ra: Record<string, unknown> | null; let rb: Record<string, unknown> | null;
  try { [ra, rb] = await Promise.all([benchmarkApi.get(a), benchmarkApi.get(b)]); } catch (e) {
    return <ErrorPanel error={describeError(e)} context="AI benchmark reports API" />;
  }
  const back = <BackLink href="/learning/benchmarks" label="Benchmark reports" />;
  const sa = normalizeReportSummary(ra); const sb = normalizeReportSummary(rb);
  if (!sa || !sb) return <>{back}<Empty>One of the reports was not found.</Empty></>;
  const rows = kpiDelta(sa, sb);
  const kindOf = (key: string) => KPI_COLUMNS.find((k) => k.key === key)?.kind ?? 'rate';
  return (
    <div className="space-y-6">
      {back}
      {sa.config && sb.config && sa.config !== sb.config ? <Notice tone="warn">The reports use different configs ({sa.config} vs {sb.config}): deltas compare different task sets.</Notice> : null}
      {sb.simulated || !sb.heldout ? <Notice tone="info">The candidate run is {sb.simulated ? 'simulated' : 'not on the held-out set'}: it cannot justify a Loop C adoption on its own.</Notice> : null}
      <Panel id="h-cmp" title="KPI comparison" flush description={<>A = <Mono>{sa.reportId}</Mono> · B = <Mono>{sb.reportId}</Mono></>}>
        <TableWrap label="KPI comparison"><table className="tbl">
          <thead><tr><th scope="col">KPI</th><th scope="col" className="text-right">A</th><th scope="col" className="text-right">B</th><th scope="col" className="text-right">Δ (B − A)</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.key}>
              <th scope="row" className="font-normal">{r.label}</th>
              <td className="text-right tabular-nums">{formatKpi(r.a, kindOf(r.key))}</td><td className="text-right tabular-nums">{formatKpi(r.b, kindOf(r.key))}</td>
              <td className={`text-right tabular-nums ${r.better === true ? 'text-emerald-700 dark:text-emerald-300' : r.better === false ? 'text-red-700 dark:text-red-300' : 'muted'}`}>
                {r.delta === null ? '-' : kindOf(r.key) === 'usd' ? `${r.delta > 0 ? '+' : ''}$${r.delta.toFixed(2)}` : `${r.delta > 0 ? '+' : ''}${(r.delta * 100).toFixed(1)} pp`}
              </td>
            </tr>
          ))}</tbody>
        </table></TableWrap>
      </Panel>
    </div>
  );
}
