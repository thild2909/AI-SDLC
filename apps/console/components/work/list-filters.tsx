'use client';
/**
 * Work list filters that apply as soon as they change (project, risk tier). The stage filter lives in the pipeline rail.
 * Plain GET form underneath, so it still works without JavaScript (the Apply button is shown only then).
 */
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { RiskIcon, riskLabel } from '@/components/issues/icons';

const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;

export function WorkListFilters({ projects, projectId, riskTier, status }: {
  projects: { projectId: string; name: string }[]; projectId: string | undefined; riskTier: string | undefined; status: string | undefined;
}) {
  const router = useRouter();
  const path = usePathname();
  const sp = useSearchParams();
  const [pending, start] = useTransition();
  const [js, setJs] = useState(false);
  useEffect(() => setJs(true), []);

  const go = (key: 'projectId' | 'riskTier', value: string) => {
    const next = new URLSearchParams(sp.toString());
    next.delete('cursor'); // a filter change starts from the first page
    if (value) next.set(key, value); else next.delete(key);
    start(() => router.push(`${path}${next.size ? `?${next}` : ''}`));
  };

  return (
    <form method="get" className="flex flex-wrap items-center gap-2" aria-label="Filter work items" aria-busy={pending}>
      {status ? <input type="hidden" name="status" value={status} /> : null}
      <label className="flex items-center">
        <span className="sr-only">Project</span>
        <select name="projectId" defaultValue={projectId ?? ''} onChange={(e) => go('projectId', e.target.value)} className="!min-h-7 !h-7 min-w-40 !rounded-md !text-label">
          <option value="">All projects</option>
          {projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
        </select>
      </label>
      <fieldset className="flex items-center">
        <legend className="sr-only">Risk tier</legend>
        <div className="flex rounded-lg bg-zinc-100 p-[3px] dark:bg-white/[0.06]">
          {(['', ...TIERS] as const).map((t) => {
            const on = (riskTier ?? '') === t;
            return (
              <label key={t || 'any'} title={t ? riskLabel(t) : 'Any risk tier'} className={`flex h-[22px] cursor-pointer items-center gap-1 rounded-[5px] px-2 text-label tabular-nums transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring ${on ? 'bg-canvas font-medium text-ink shadow-[0_1px_2px_rgb(15_23_42/0.08)] dark:bg-white/10 dark:text-zinc-50' : 'text-zinc-500 hover:text-ink dark:text-zinc-400 dark:hover:text-zinc-50'}`}>
                <input type="radio" name="riskTier" value={t} defaultChecked={on} className="sr-only" onChange={() => go('riskTier', t)} />
                {t ? <RiskIcon tier={t} className="size-3" /> : null}{t || 'Any risk'}
              </label>
            );
          })}
        </div>
      </fieldset>
      {pending ? <span className="muted text-caption" role="status">Updating…</span> : null}
      {js ? null : <button className="btn-secondary !h-7">Apply</button>}
    </form>
  );
}
