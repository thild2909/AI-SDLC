/** Evidence explorer views (server-safe). Invariant: unexamined / not_run / skipped / missing are never shown as passes. */
import Link from 'next/link';
import { Badge, Empty, Level, TableWrap } from '@/components/ui';
import {
  GATE_LABELS, PROOF_LEVELS, buildCoverageView, buildGateRows, buildProofMatrix, requiredGatesFor, shortAcId, sortUnknowns, traceabilitySummary,
  type AcLike, type CoverageLike, type GateLike, type TraceRowLike, type UnknownLike,
} from '@/lib/evidence';
import { humanize } from '@/lib/format';
import { TONE_BADGE, TONE_GLYPH, statusTone } from '@/lib/status';

const evLink = (id: string) => <Link key={id} href={`/evidence/record/${encodeURIComponent(id)}`} className="mono">{id}</Link>;

export function ProofMatrix({ acs }: { acs: readonly AcLike[] }) {
  const m = buildProofMatrix(acs);
  if (!m.rows.length) return <Empty>No acceptance criteria — a bundle without ACs can never be verified.</Empty>;
  const cellCls = { met: TONE_BADGE.ok, gap: TONE_BADGE.bad, beyond: 'bg-transparent text-slate-400 dark:text-slate-600' } as const;
  return (
    <div className="space-y-2">
      <p className="text-sm"><strong>{m.passed}</strong> of {m.total} ACs proven at the required level.</p>
      <TableWrap label="Acceptance criteria by proof level">
        <table className="tbl">
          <caption className="sr-only">Rows: acceptance criteria. Columns: proof levels P0–P4. Met = reached with proving evidence; Gap = required but missing.</caption>
          <thead><tr><th scope="col">AC</th><th scope="col">Result</th>{PROOF_LEVELS.map((l) => <th key={l} scope="col" className="text-center">{l}</th>)}<th scope="col">Evidence</th><th scope="col">Reasons</th></tr></thead>
          <tbody>
            {m.rows.map((r) => (
              <tr key={r.acId}>
                <th scope="row" className="mono text-left font-normal">{r.acId}{r.required ? '' : <span className="muted"> (optional)</span>}</th>
                <td><Badge value={r.result} /></td>
                {r.cells.map((c) => (
                  <td key={c.level} className="text-center">
                    <span className={`inline-flex h-6 w-9 items-center justify-center rounded text-xs font-semibold ${cellCls[c.state]} ${c.isRequired ? 'ring-2 ring-indigo-600 dark:ring-indigo-400' : ''}`}
                      title={`${c.level}: ${c.state}${c.isRequired ? ' (required level)' : ''}`}>
                      {c.state === 'met' ? '✓' : c.state === 'gap' ? '✕' : '·'}<span className="sr-only"> {c.state}{c.isRequired ? ', required' : ''}</span>
                    </span>
                  </td>
                ))}
                <td className="tabular-nums">{r.evidenceCount}</td>
                <td className="text-xs">{r.reasons.join('; ') || '—'}{r.unknowns.length ? <div className="text-amber-700 dark:text-amber-300">unknowns: {r.unknowns.join(', ')}</div> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableWrap>
      <p className="muted text-xs">Outlined cell = required level for the tier. ✓ met · ✕ gap · · beyond requirement.</p>
    </div>
  );
}

export function GateTable({ gates, tier }: { gates: Partial<Record<string, GateLike>>; tier: string }) {
  const rows = buildGateRows(gates, requiredGatesFor(tier));
  return (
    <TableWrap label="Quality gates">
      <table className="tbl">
        <thead><tr><th scope="col">Gate</th><th scope="col">Required ({tier})</th><th scope="col">Status</th><th scope="col">Proof</th><th scope="col">Evidence</th><th scope="col">Reasons</th></tr></thead>
        <tbody>
          {rows.map((g) => (
            <tr key={g.gate} className={g.required ? '' : 'opacity-70'}>
              <th scope="row" className="text-left font-normal"><span className="mono font-semibold">{g.gate}</span> <span className="muted text-xs">{GATE_LABELS[g.gate]}</span></th>
              <td>{g.required ? 'yes' : 'no'}</td>
              <td><Badge value={g.status} />{g.waiverApprovalId ? <div className="text-xs">waived by approval <span className="mono">{g.waiverApprovalId}</span></div> : null}</td>
              <td><Level value={g.proofLevel ?? null} /></td>
              <td className="tabular-nums">{g.evidenceCount}</td>
              <td className="text-xs">{g.reasons.join('; ') || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableWrap>
  );
}

export function CoverageTable({ ledger }: { ledger: CoverageLike | null | undefined }) {
  const v = buildCoverageView(ledger);
  if (!v.rows.length) return <Empty>No coverage ledger (no platform-held spec for this task). Absence of coverage is not coverage.</Empty>;
  return (
    <div className="space-y-2">
      <p className="text-sm">{v.passedDeclared}/{v.declared} declared (AC, method) cells passed · <strong className="text-amber-800 dark:text-amber-300">{v.unexamined} unexamined</strong> ({v.unexaminedDeclared} declared).</p>
      <TableWrap label="Coverage ledger">
        <table className="tbl">
          <thead><tr><th scope="col">AC</th>{v.methods.map((m) => <th key={m} scope="col" className="text-center">{humanize(m)}</th>)}</tr></thead>
          <tbody>{v.rows.map((r) => (
            <tr key={r.acId}>
              <th scope="row" className="mono text-left font-normal">{shortAcId(r.acId)}</th>
              {r.cells.map((c) => {
                const t = statusTone(c.outcome);
                return (
                  <td key={c.method} className="text-center">
                    <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs ${TONE_BADGE[t]} ${c.declared ? 'font-semibold ring-1' : 'opacity-80'}`} title={`${c.method}: ${c.outcome}${c.declared ? ' (declared)' : ''}`}>
                      <span aria-hidden="true">{TONE_GLYPH[t]}</span>{humanize(c.outcome)}{c.declared ? <span className="sr-only"> declared</span> : null}
                    </span>
                  </td>
                );
              })}
            </tr>
          ))}</tbody>
        </table>
      </TableWrap>
      <p className="muted text-xs">Bold = method declared by the AC. Any cell without evidence is shown as <em>unexamined</em>, never as clean.</p>
    </div>
  );
}

export function UnknownsList({ unknowns }: { unknowns: readonly UnknownLike[] }) {
  const us = sortUnknowns(unknowns);
  if (!us.length) return <Empty>No unknowns recorded.</Empty>;
  return (
    <ul className="space-y-2 text-sm">
      {us.map((u) => (
        <li key={u.unknownId} className="flex flex-wrap items-start gap-2">
          <Badge value={u.severity} tone={u.severity === 'high' ? 'bad' : u.severity === 'medium' ? 'warn' : 'muted'} />
          <Badge value={u.status} />
          {u.blocking ? <Badge value="blocking" tone="bad" label="Blocks Ready" /> : null}
          <span className="min-w-0 flex-1">{u.question} <span className="mono muted">{u.unknownId}</span></span>
        </li>
      ))}
    </ul>
  );
}

export function TraceabilityTable({ rows }: { rows: readonly TraceRowLike[] }) {
  if (!rows.length) return <Empty>No traceability rows (no platform-held spec).</Empty>;
  const s = traceabilitySummary(rows);
  const list = (xs: readonly string[], render?: (x: string) => React.ReactNode) => xs.length ? <span className="flex flex-wrap gap-1">{xs.map((x) => render ? render(x) : <span key={x} className="mono">{x}</span>)}</span> : <span className="muted">—</span>;
  return (
    <div className="space-y-2">
      <p className="text-sm">{s.total} ACs · {s.withTests} with tests · {s.withApprovals} with approvals · <strong className="text-amber-800 dark:text-amber-300">{s.unexamined} unexamined</strong></p>
      <TableWrap label="Traceability">
        <table className="tbl">
          <thead><tr><th scope="col">AC</th><th scope="col">Tasks</th><th scope="col">Commits</th><th scope="col">Tests</th><th scope="col">Evidence</th><th scope="col">Approvals</th><th scope="col">Releases</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.acId}>
              <th scope="row" className="text-left font-normal"><span className="mono">{shortAcId(r.acId)}</span> {r.unexamined ? <Badge value="unexamined" /> : null}</th>
              <td>{list(r.tasks, (t) => <Link key={t} href={`/evidence/${encodeURIComponent(t)}`} className="mono">{t}</Link>)}</td>
              <td>{list(r.commits.map((c) => c.slice(0, 10)))}</td>
              <td>{list(r.tests)}</td>
              <td>{list(r.evidenceIds, evLink)}</td>
              <td>{list(r.approvals)}</td>
              <td>{list(r.releases)}</td>
            </tr>
          ))}</tbody>
        </table>
      </TableWrap>
    </div>
  );
}

export { evLink };
