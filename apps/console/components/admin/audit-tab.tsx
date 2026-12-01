'use client';
/** Admin audit trail (append-only admin.audit_log; each entry references its hash-chained event). */
import { useState } from 'react';
import { Empty, Mono, Section, TableWrap, Time } from '@/components/ui';
import { actionLabel, groupByDay } from '@/lib/admin';
import { trpc } from '@/lib/trpc/react';
import { QueryState } from './shared';

const KINDS = ['', 'user', 'team', 'session', 'api_token', 'sso_config', 'integration'] as const;

export function AuditTab() {
  const [targetKind, setTargetKind] = useState<string>('');
  const [before, setBefore] = useState<string[]>([]);
  const q = trpc.admin.audit.useQuery({ limit: 50, ...(targetKind ? { targetKind } : {}), ...(before.at(-1) ? { before: before.at(-1) } : {}) });
  return (
    <Section id="h-audit" title="Admin audit trail" actions={
      <label className="flex items-center gap-2 text-sm">Target
        <select value={targetKind} onChange={(e) => { setTargetKind(e.target.value); setBefore([]); }}>{KINDS.map((k) => <option key={k} value={k}>{k || 'all'}</option>)}</select>
      </label>
    }>
      <QueryState q={q} label="admin.audit">
        {(d) => d.items.length === 0 ? <Empty>No admin events{targetKind ? ` for ${targetKind}` : ''}.</Empty> : (
          <>
            {groupByDay(d.items).map((g) => (
              <div key={g.day} className="mb-4">
                <h3 className="muted mb-1 text-xs font-semibold">{g.day}</h3>
                <TableWrap label={`Audit entries ${g.day}`}>
                  <table className="tbl">
                    <thead><tr><th scope="col">When</th><th scope="col">Action</th><th scope="col">Actor</th><th scope="col">Target</th><th scope="col">Detail</th><th scope="col">Event</th></tr></thead>
                    <tbody>{g.items.map((e) => (
                      <tr key={e.auditId}>
                        <td><Time iso={e.at} /></td>
                        <td>{actionLabel(e.action)}</td>
                        <td className="mono text-xs">{e.actor}</td>
                        <td className="text-xs">{e.targetKind} <Mono>{e.targetId}</Mono></td>
                        <td className="max-w-md text-xs"><code className="mono break-all">{JSON.stringify(e.detail)}</code></td>
                        <td><Mono>{e.eventId}</Mono></td>
                      </tr>
                    ))}</tbody>
                  </table>
                </TableWrap>
              </div>
            ))}
            <div className="flex gap-2">
              <button type="button" className="btn-ghost" disabled={!before.length} onClick={() => setBefore(before.slice(0, -1))}>Newer</button>
              <button type="button" className="btn-ghost" disabled={!d.nextBefore} onClick={() => d.nextBefore && setBefore([...before, d.nextBefore])}>Older</button>
            </div>
          </>
        )}
      </QueryState>
    </Section>
  );
}
