/** Inline-SVG charts (no chart library). Every chart carries a text alternative (aria-label + hidden data table). */
import { bandPath, formatRate, linePath, niceTicks, scaleX, scaleY, seriesDomain } from '@/lib/format';

const W = 640;

export function CompletionVsVerified({ completion, verified, gap }: { completion: number | null; verified: number | null; gap: number | null }) {
  const w = 320; const h = 20;
  const bar = (v: number | null) => Math.max(0, Math.min(1, v ?? 0)) * w;
  return (
    <svg viewBox={`0 0 ${w} ${h * 2 + 12}`} className="h-auto w-full max-w-sm" role="img"
      aria-label={`Task completion ${formatRate(completion)} versus verified success ${formatRate(verified)}; false-completion gap ${formatRate(gap)}`}>
      <rect x="0" y="0" width={w} height={h} rx="4" className="fill-zinc-200 dark:fill-zinc-800" />
      <rect x="0" y="0" width={bar(completion)} height={h} rx="4" className="fill-amber-500 dark:fill-amber-400" />
      <rect x="0" y={h + 12} width={w} height={h} rx="4" className="fill-zinc-200 dark:fill-zinc-800" />
      <rect x="0" y={h + 12} width={bar(verified)} height={h} rx="4" className="fill-emerald-600 dark:fill-emerald-400" />
      {completion !== null && verified !== null && completion > verified ? (
        <rect x={bar(verified)} y={h + 12} width={bar(completion) - bar(verified)} height={h} className="fill-red-500/30 stroke-red-600 dark:stroke-red-400" strokeDasharray="3 2" />
      ) : null}
    </svg>
  );
}

export interface Series { name: string; values: (number | null)[]; stroke: string; swatch: string; dashed?: boolean }

export function LineChart({ labels, series, kind = 'auto', format, ariaLabel, band, bars, height = 180 }: {
  labels: string[]; series: Series[]; kind?: 'rate' | 'auto'; format: (v: number) => string; ariaLabel: string;
  /** shade between series[upper] and series[lower] */ band?: { upper: number; lower: number; fill: string; name: string };
  /** optional column series drawn behind the lines (own scale, right axis implied) */ bars?: { name: string; values: (number | null)[]; fill: string; swatch: string };
  height?: number;
}) {
  const pad = 28;
  const domain = seriesDomain(series.flatMap((s) => s.values), kind);
  const ticks = niceTicks(domain[0], domain[1], 4).filter((t) => t >= domain[0] && t <= domain[1]);
  const n = labels.length;
  const barMax = Math.max(1, ...(bars?.values.filter((v): v is number => typeof v === 'number') ?? [0]));
  const bw = n > 0 ? Math.max(2, ((W - 2 * pad) / Math.max(1, n)) * 0.6) : 0;
  if (n === 0) return <p className="muted text-sm">No data in this window.</p>;
  return (
    <figure>
      <svg viewBox={`0 0 ${W} ${height}`} className="h-auto w-full" role="img" aria-label={ariaLabel}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad} x2={W - pad / 2} y1={scaleY(t, height, pad, domain)} y2={scaleY(t, height, pad, domain)} className="stroke-zinc-200 dark:stroke-zinc-800" />
            <text x={pad - 4} y={scaleY(t, height, pad, domain)} textAnchor="end" dominantBaseline="middle" className="fill-zinc-500 text-[10px] dark:fill-zinc-400">{format(t)}</text>
          </g>
        ))}
        {bars ? bars.values.map((v, i) => typeof v === 'number' && v > 0 ? (
          <rect key={i} x={scaleX(i, n, W, pad) - bw / 2} width={bw} y={height - pad - (v / barMax) * (height - 2 * pad)} height={(v / barMax) * (height - 2 * pad)} className={bars.fill} />
        ) : null) : null}
        {band ? <path d={bandPath(series[band.upper]!.values, series[band.lower]!.values, W, height, pad, domain)} className={band.fill} /> : null}
        {series.map((s) => (
          <path key={s.name} d={shift(linePath(s.values, W, height, pad, domain), s.values.length)} fill="none" strokeWidth={2} strokeDasharray={s.dashed ? '5 3' : undefined} className={s.stroke} />
        ))}
        {series.map((s) => s.values.map((v, i) => typeof v === 'number' ? <circle key={`${s.name}-${i}`} cx={scaleX(i, n, W, pad)} cy={scaleY(v, height, pad, domain)} r={2.5} className={s.swatch} /> : null))}
        <text x={pad} y={height - 6} className="fill-zinc-500 text-[10px] dark:fill-zinc-400">{labels[0]}</text>
        {n > 1 ? <text x={W - pad / 2} y={height - 6} textAnchor="end" className="fill-zinc-500 text-[10px] dark:fill-zinc-400">{labels[n - 1]}</text> : null}
      </svg>
      <figcaption className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {series.map((s) => <span key={s.name} className="inline-flex items-center gap-1"><i aria-hidden="true" className={`inline-block h-2 w-4 rounded ${s.swatch}`} />{s.name}</span>)}
        {band ? <span className="inline-flex items-center gap-1"><i aria-hidden="true" className={`inline-block h-2 w-4 rounded ${band.fill}`} />{band.name}</span> : null}
        {bars ? <span className="inline-flex items-center gap-1"><i aria-hidden="true" className={`inline-block h-2 w-4 rounded ${bars.swatch}`} />{bars.name}</span> : null}
      </figcaption>
      <table className="sr-only">
        <caption>{ariaLabel}</caption>
        <thead><tr><th scope="col">Date</th>{series.map((s) => <th key={s.name} scope="col">{s.name}</th>)}{bars ? <th scope="col">{bars.name}</th> : null}</tr></thead>
        <tbody>{labels.map((l, i) => <tr key={l}><th scope="row">{l}</th>{series.map((s) => <td key={s.name}>{typeof s.values[i] === 'number' ? format(s.values[i] as number) : '-'}</td>)}{bars ? <td>{bars.values[i] ?? '-'}</td> : null}</tr>)}</tbody>
      </table>
    </figure>
  );
}

/** linePath() spaces points with stepX=(w-2pad)/(n-1) starting at pad — identical to scaleX for n>1; a single point is centred. */
function shift(d: string, n: number) {
  if (n !== 1 || !d) return d;
  return d.replace(/^M([\d.]+),/, `M${(W / 2).toFixed(1)},`);
}

export function BarList({ rows, format, label }: { rows: { label: string; value: number; share: number }[]; format?: (v: number) => string; label: string }) {
  return (
    <ul className="space-y-0.5" aria-label={label}>
      {rows.map((r) => {
        const w = r.share > 0 ? Math.max(1.5, Math.min(100, r.share * 100)) : 0; // a sliver stays visible for small values
        return (
          <li key={r.label} className="grid grid-cols-[minmax(6rem,11rem)_minmax(0,1fr)_3.5rem] items-center gap-3 rounded-md px-1.5 py-1 text-label transition-colors hover:bg-hover dark:hover:bg-hover-dark"
            title={`${r.label}: ${format ? format(r.value) : r.value} (${Math.round(r.share * 100)}%)`}>
            <span className="truncate text-zinc-700 dark:text-zinc-200">{r.label}</span>
            <span aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-white/[0.08]">
              <span className="block h-full rounded-full bg-brand-600 dark:bg-brand-400" style={{ width: `${w}%` }} />
            </span>
            <span className="text-right font-medium tabular-nums text-ink dark:text-zinc-100">{format ? format(r.value) : r.value}</span>
          </li>
        );
      })}
    </ul>
  );
}
