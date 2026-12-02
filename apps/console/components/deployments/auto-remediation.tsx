'use client';
/**
 * Per-environment opt-in for autonomous incident recovery (platform monitoring/remediation.ts): default off. When on,
 * an incident the RCA links to the current release with high confidence is rolled back automatically through the policy
 * engine, then recovery is verified and escalated to the Inbox if it fails. Leads/admins edit; everyone sees the state
 * and the recent automatic attempts.
 */
import Link from 'next/link';
import { useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, Time } from '@/components/ui';
import { SEVERITIES, draftOf, parseRemediationDraft, remediationSummary, remediationTone, type RemediationDraft } from '@/lib/auto-remediation';
import { humanize } from '@/lib/format';
import { trpc } from '@/lib/trpc/react';

export function AutoRemediationForm({ projectId, environmentId, environmentName, canEdit }: { projectId: string; environmentId: string; environmentName: string; canEdit: boolean }) {
  const utils = trpc.useUtils();
  const settings = trpc.monitoring.remediation.settings.useQuery({ projectId });
  const attempts = trpc.monitoring.remediation.list.useQuery({ environmentId, limit: 5 });
  const [draft, setDraft] = useState<RemediationDraft | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const save = trpc.monitoring.remediation.updateSettings.useMutation({ onSuccess: () => { setDraft(null); void utils.monitoring.remediation.settings.invalidate({ projectId }); } });
  if (settings.isLoading) return <p className="muted text-xs">Loading automatic rollback settings…</p>;
  if (settings.error) return <MutationStatus error={settings.error} />;
  const s = settings.data?.items.find((x) => x.environmentId === environmentId);
  if (!s) return null;
  const d = draft ?? draftOf(s);
  const set = (patch: Partial<RemediationDraft>) => setDraft({ ...d, ...patch });
  const id = `ar-${environmentId}`;
  return (
    <div className="space-y-2 text-sm">
      <form className="flex flex-wrap items-end gap-3" aria-label={`Automatic rollback for ${environmentName}`} onSubmit={(e) => {
        e.preventDefault();
        const r = parseRemediationDraft(environmentId, d, s.revision);
        if (!r.ok) { setErrors(r.errors); return; }
        setErrors([]); save.mutate(r.input);
      }}>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={d.enabled} onChange={(e) => set({ enabled: e.target.checked })} disabled={!canEdit} aria-describedby={`${id}-hint`} />
          Roll back automatically
        </label>
        <label className="flex flex-col gap-1">Min. severity
          <select value={d.minSeverity} onChange={(e) => set({ minSeverity: e.target.value })} disabled={!canEdit}>{SEVERITIES.map((v) => <option key={v} value={v}>{v} or worse</option>)}</select>
        </label>
        <label className="flex flex-col gap-1">Min. RCA confidence (%)
          <input type="number" min={50} max={100} step={1} className="w-24" value={d.minConfidencePct} onChange={(e) => set({ minConfidencePct: e.target.value })} disabled={!canEdit} />
        </label>
        <label className="flex flex-col gap-1">Max per window
          <input type="number" min={1} max={10} className="w-20" value={d.maxPerWindow} onChange={(e) => set({ maxPerWindow: e.target.value })} disabled={!canEdit} />
        </label>
        <label className="flex flex-col gap-1">Window (min)
          <input type="number" min={5} max={1440} className="w-24" value={d.windowMinutes} onChange={(e) => set({ windowMinutes: e.target.value })} disabled={!canEdit} />
        </label>
        <label className="flex flex-col gap-1">Verify recovery (min)
          <input type="number" min={1} max={240} className="w-24" value={d.verifyMinutes} onChange={(e) => set({ verifyMinutes: e.target.value })} disabled={!canEdit} />
        </label>
        {canEdit ? <button className="btn-secondary" disabled={save.isPending || !draft}>Save</button> : null}
      </form>
      <p id={`${id}-hint`} className="muted text-xs">
        {remediationSummary(s)} {s.revision ? `Revision ${s.revision}${s.updatedBy ? ` by ${s.updatedBy}` : ''}.` : 'Default: off.'}
        {' '}Every automatic rollback is evaluated by the policy engine, audited and posted to the <Link href="/inbox" className="underline">Inbox</Link>.
      </p>
      {errors.length ? <p role="alert" className="text-xs text-red-700 dark:text-red-300">{errors.join('; ')}</p> : null}
      <MutationStatus error={save.error} pending={save.isPending} />
      {attempts.data?.items.length ? (
        <ul className="space-y-1" aria-label={`Recent automatic rollbacks on ${environmentName}`}>
          {attempts.data.items.map((a) => (
            <li key={a.remediationId} className="flex flex-wrap items-center gap-2 text-xs">
              <Badge value={a.status} tone={remediationTone(a.status)} label={humanize(a.status)} />
              <Link className="underline" href={`/monitoring/${encodeURIComponent(a.incidentId)}`}>{a.incidentId}</Link>
              <span className="muted">release {a.releaseId} · {Math.round(a.confidence * 100)}% · {a.severity}{a.reason ? ` · ${a.reason}` : ''}</span>
              <Time iso={a.requestedAt} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
