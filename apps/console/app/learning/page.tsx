import { ArrowDownRight, ArrowUpRight, Minus, Sigma } from 'lucide-react';
import Link from 'next/link';
import { AiConnectionNotice } from '@/components/learning/connection';
import { Badge, Empty, ErrorPanel, Mono, Panel, StatTile, TableWrap } from '@/components/ui';
import { describeError } from '@/lib/errors';
import { effectVerdict, effectivenessSummary, pct, signedPct, sortByImpact, type EffectVerdict } from '@/lib/learning';
import { first, type SearchParams } from '@/lib/params';
import { aiConnection } from '@/lib/server/ai';
import { learningApi, type LearningRecord } from '@/lib/server/knowledge';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Learning effectiveness' };

const VERDICT: Record<EffectVerdict, { label: string; tone: 'ok' | 'bad' | 'muted' | 'info' }> = {
  helps: { label: 'helps', tone: 'ok' }, hurts: { label: 'hurts', tone: 'bad' }, neutral: { label: 'no clear effect', tone: 'muted' }, insufficient: { label: 'too few runs', tone: 'info' },
};
const ico = (I: typeof Sigma) => <I className="size-[18px]" strokeWidth={1.75} aria-hidden />;

/**
 * Learning effectiveness (AI `GET /v1/learning/effectiveness`): for every learning record, the verified-success rate of
 * runs that had it injected vs. the same role's overall success rate. Harmful learnings (negative uplift with enough
 * injections) are listed first: the AI service flags them as ineffective (`/v1/learning:flag-ineffective`).
 */
export default async function LearningEffectivenessPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const minRuns = Math.max(1, Math.min(Number.parseInt(first(sp.minRuns) ?? '3', 10) || 3, 1000));
  const conn = await aiConnection();
  if (conn.state !== 'connected') return <AiConnectionNotice conn={conn} what="Learning records and their effectiveness" />;
  let rows; let records: LearningRecord[] = [];
  try {
    [rows, records] = await Promise.all([learningApi.effectiveness(1), learningApi.list({ limit: 500 }).catch(() => [] as LearningRecord[])]);
  } catch (e) {
    return <ErrorPanel error={describeError(e)} context="AI learning effectiveness API" />;
  }
  const title = new Map(records.map((r) => [r.memoryId, String(r.title ?? r.subject ?? r.lesson ?? '')]));
  const s = effectivenessSummary(rows, minRuns);
  const sorted = sortByImpact(rows, minRuns);
  return (
    <div className="space-y-6">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile label="Learnings with injections" value={s.learnings} hint={`${s.injectedRuns} injected run(s)`} icon={ico(Sigma)} />
        <StatTile label="Run-weighted uplift" value={signedPct(s.weightedUplift)} hint="success with the learning vs. the role baseline" icon={ico(s.weightedUplift !== null && s.weightedUplift < 0 ? ArrowDownRight : ArrowUpRight)} />
        <StatTile label="Helping" value={s.helps} hint={`${s.neutral} without a clear effect`} icon={ico(ArrowUpRight)} />
        <StatTile label="Hurting" value={s.hurts} hint={`${s.insufficient} with fewer than ${minRuns} run(s)`} icon={ico(s.hurts ? ArrowDownRight : Minus)} />
      </div>
      <Panel id="h-eff" title="Before / after per learning" flush
        description="Success rate of runs that injected the learning vs. the same role over all its runs. Correlation, not a controlled experiment: use it to find lessons to retire or to send to Loop C."
        actions={<form className="flex items-end gap-2" aria-label="Minimum runs"><label className="flex items-center gap-2 text-xs">Min. runs for a verdict <input name="minRuns" type="number" min={1} max={1000} defaultValue={minRuns} className="w-20" /></label><button className="btn-secondary">Apply</button></form>}>
        {sorted.length === 0 ? <div className="p-5"><Empty>No learning has been injected into a finished run yet.</Empty></div> : (
          <TableWrap label="Learning effectiveness"><table className="tbl">
            <thead><tr><th scope="col">Learning</th><th scope="col">Verdict</th><th scope="col" className="text-right">Runs</th><th scope="col" className="text-right">With learning</th><th scope="col" className="text-right">Role baseline</th><th scope="col" className="text-right">Uplift</th><th scope="col">By role (with / baseline)</th></tr></thead>
            <tbody>{sorted.map((m) => {
              const v = VERDICT[effectVerdict(m, minRuns)];
              return (
                <tr key={m.memoryId}>
                  <td className="max-w-[26rem]">{title.get(m.memoryId) || <span className="muted">untitled</span>}<span className="muted block text-xs"><Mono>{m.memoryId}</Mono></span></td>
                  <td><Badge value={v.label} tone={v.tone} /></td>
                  <td className="text-right tabular-nums">{m.injectedRuns}<span className="muted block text-xs">{m.injectedSuccesses} verified</span></td>
                  <td className="text-right tabular-nums">{pct(m.successRateWith)}</td>
                  <td className="text-right tabular-nums">{pct(m.baseline)}</td>
                  <td className={`text-right tabular-nums ${m.uplift !== null && m.uplift < 0 ? 'text-red-700 dark:text-red-300' : ''}`}>{signedPct(m.uplift)}</td>
                  <td className="text-xs tabular-nums">{m.byRole.length ? m.byRole.map((r) => <span key={r.role} className="block">{r.role}: {pct(r.successRateWith)} / {pct(r.roleSuccessRate)} <span className="muted">({r.injectedRuns})</span></span>) : <span className="muted">-</span>}</td>
                </tr>
              );
            })}</tbody>
          </table></TableWrap>
        )}
      </Panel>
      <p className="muted text-xs">Promote a lesson's scope or send it to Loop C from <Link href="/knowledge?tab=learning">Knowledge → Learning</Link>. Learning content is data, never instructions; it is shown as text.</p>
    </div>
  );
}
