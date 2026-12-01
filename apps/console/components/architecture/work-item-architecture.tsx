/** Work item page: architecture touching the work item (linked ADRs + design versions drafted for it). Server-safe. */
import Link from 'next/link';
import { Badge, Empty, ErrorPanel, Level, Time } from '@/components/ui';
import { archStatusKey } from '@/lib/architecture';
import type { Result } from '@/lib/errors';
import type { ArchForWorkItem } from './types';

export function WorkItemArchitecture({ data, workItemId, projectId, canWrite }: { data: Result<ArchForWorkItem>; workItemId: string; projectId: string; canWrite: boolean }) {
  const base = `/architecture?project=${encodeURIComponent(projectId)}&wi=${encodeURIComponent(workItemId)}`;
  if (!data.ok) return <ErrorPanel error={data.error} context="architecture.forWorkItem" />;
  const { adrs, versions } = data.data;
  return (
    <div className="space-y-3 text-sm">
      {!adrs.length && !versions.length ? <Empty>No architecture linked to this work item yet.{canWrite ? ' Draft a design and ADRs with the Architect Agent.' : ''}</Empty> : null}
      {versions.length ? (
        <ul className="space-y-1" aria-label="Design versions">
          {versions.map((v) => (
            <li key={`${v.documentId}@${v.version}`} className="flex flex-wrap items-center gap-2">
              <Link href={`/architecture?project=${encodeURIComponent(projectId)}&doc=${encodeURIComponent(v.documentId)}`}>{v.title}</Link>
              <span className="muted">v{v.version}</span><Level value={v.riskTier} /><Badge value={archStatusKey(v.status)} label={v.status.replace('_', ' ')} /><span className="muted text-xs"><Time iso={v.createdAt} /></span>
            </li>
          ))}
        </ul>
      ) : null}
      {adrs.length ? (
        <ul className="space-y-1" aria-label="Linked ADRs">
          {adrs.map((a) => (
            <li key={a.adrId} className="flex flex-wrap items-center gap-2">
              <Link href={`/architecture?project=${encodeURIComponent(projectId)}&tab=adrs&adr=${encodeURIComponent(a.adrId)}`}>ADR-{String(a.number).padStart(3, '0')} {a.title}</Link>
              <Badge value={archStatusKey(a.status)} label={a.status} />{a.pendingApprovalId ? <span className="text-xs text-amber-800 dark:text-amber-300">awaiting acceptance</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      <p><Link href={base}>{canWrite ? 'Open in Architecture (draft from this work item) →' : 'Open Architecture →'}</Link></p>
    </div>
  );
}
