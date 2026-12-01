'use client';
/** Admin audit trail (append-only admin.audit_log; each entry references its hash-chained event). */
import { Fragment, useState } from 'react';
import { Empty, Mono, Panel, TableWrap, Time } from '@/components/ui';
import { actionLabel, groupByDay } from '@/lib/admin';
import { trpc } from '@/lib/trpc/react';
import { QueryState } from './shared';

const KINDS = [['', 'All'], ['user', 'Users'], ['team', 'Teams'], ['session', 'Sessions'], ['api_token', 'API tokens'], ['sso_config', 'SSO'], ['integration', 'Integrations']] as const;

export function AuditTab() {
  const [targetKind, setTargetKind] = useState<string>('');
  const [before, setBefore] = useState<string[]>([]);
  const q = trpc.admin.audit.useQuery({ limit: 50, ...(targetKind ? { targetKind } : {}), ...(before.at(-1) ? { before: before.at(-1) } : {}) });
  return (
    <Panel id="h-audit" title="Events" description="Append-only. Each entry points to its event in the audit chain." flush>
      <div className="flex flex-wrap gap-1 border-b border-line px-4 py-2 dark:border-line-dark" role="group" aria-label="Filter by target">
        {KINDS.map(([k, label]) => <button key={k} type="button" className="pill" aria-pressed={targetKind === k} onClick={() => { setTargetKind(k); setBefore([]); }}>{label}</button>)}
      </div>
      <QueryState q={q} label="admin.audit">
        {(d) => d.items.length === 0 ? <div className="p-5"><Empty>No admin events{targetKind ? ' of this kind' : ''}.</Empty></div> : (
          <>
            <TableWrap label="Audit entries">
              <table className="tbl">
                <thead><tr><th scope="col">When</th><th scope="col">Action</th><th scope="col">Actor</th><th scope="col">Target</th><th scope="col">Detail</th><th scope="col">Event</th></tr></thead>
                <tbody>{groupByDay(d.items).map((g) => (
                  <Fragment key={g.day}>
                    <tr><th scope="colgroup" colSpan={6} className="bg-sidebar py-1.5 text-left text-xs font-medium text-zinc-500 dark:bg-sidebar-dark dark:text-zinc-400">{g.day}</th></tr>
                    {g.items.map((e) => (
                      <tr key={e.auditId}>
                        <td className="whitespace-nowrap text-xs"><Time iso={e.at} /></td>
                        <td className="font-medium">{actionLabel(e.action)}</td>
                        <td className="mono text-xs">{e.actor}</td>
                        <td className="text-xs"><span className="muted">{e.targetKind}</span> <Mono>{e.targetId}</Mono></td>
                        <td className="max-w-sm text-xs">
                          <details><summary className="muted cursor-pointer select-none">View</summary><code className="mono mt-1 block break-all rounded-lg bg-sidebar p-2 dark:bg-sidebar-dark">{JSON.stringify(e.detail, null, 1)}</code></details>
                        </td>
                        <td><Mono>{e.eventId}</Mono></td>
                      </tr>
                    ))}
                  </Fragment>
                ))}</tbody>
              </table>
            </TableWrap>
            <div className="flex justify-end gap-2 border-t border-line px-5 py-3 dark:border-line-dark">
              <button type="button" className="btn-secondary" disabled={!before.length} onClick={() => setBefore(before.slice(0, -1))}>Newer</button>
              <button type="button" className="btn-secondary" disabled={!d.nextBefore} onClick={() => d.nextBefore && setBefore([...before, d.nextBefore])}>Older</button>
            </div>
          </>
        )}
      </QueryState>
    </Panel>
  );
}
