'use client';
/** Roles & permissions matrix, rendered from the platform permission table (admin.permissions), never hardcoded here. */
import { Check, Minus } from 'lucide-react';
import { Fragment } from 'react';
import { Panel, TableWrap } from '@/components/ui';
import { trpc } from '@/lib/trpc/react';
import { QueryState } from './shared';

export function RolesTab() {
  const q = trpc.admin.permissions.useQuery();
  return (
    <QueryState q={q} label="admin.permissions">
      {(m) => {
        const areas = [...new Set(m.permissions.map((p) => p.area))];
        return (
          <div className="space-y-6">
            <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-label="Roles">
              {m.roles.map((r) => {
                const n = m.permissions.filter((p) => (p.grants as Record<string, boolean>)[r.role]).length;
                return (
                  <li key={r.role} className="panel p-4">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="mono rounded-md bg-bubble px-2 py-0.5 text-sm font-medium dark:bg-bubble-dark">{r.role}</span>
                      <span className="muted text-xs tabular-nums">{n} of {m.permissions.length}</span>
                    </div>
                    <p className="muted mt-2 text-sm">{r.description}</p>
                  </li>
                );
              })}
            </ul>
            <p className="muted text-xs">Give roles to users or teams, for the whole tenant or one project. Admin includes lead, member and approver.</p>

            <Panel id="h-matrix" title="Permission matrix" description="Which role can do what. Comes straight from the server." flush>
              <TableWrap label="Permission matrix">
                <table className="tbl">
                  <caption className="sr-only">Which role is allowed each operation (server permission table)</caption>
                  <thead><tr><th scope="col">Permission</th>{m.roles.map((r) => <th key={r.role} scope="col" className="text-center">{r.role}</th>)}<th scope="col">Guard</th></tr></thead>
                  <tbody>{areas.map((area) => (
                    <Fragment key={area}>
                      <tr><th scope="colgroup" colSpan={m.roles.length + 2} className="bg-sidebar py-1.5 text-left text-xs font-medium text-zinc-500 dark:bg-sidebar-dark dark:text-zinc-400">{area}</th></tr>
                      {m.permissions.filter((p) => p.area === area).map((p) => (
                        <tr key={p.id}>
                          <td><div>{p.label}</div><div className="mono muted text-xs">{p.id}</div></td>
                          {m.roles.map((r) => {
                            const ok = (p.grants as Record<string, boolean>)[r.role];
                            return (
                              <td key={r.role} className="text-center" aria-label={`${r.role}: ${ok ? 'allowed' : 'denied'}`}>
                                {ok ? <Check className="mx-auto size-4 text-emerald-600 dark:text-emerald-400" aria-hidden /> : <Minus className="mx-auto size-3.5 text-zinc-300 dark:text-zinc-600" aria-hidden />}
                              </td>
                            );
                          })}
                          <td className="mono muted text-xs">{p.guard.join(' | ')}</td>
                        </tr>
                      ))}
                    </Fragment>
                  ))}</tbody>
                </table>
              </TableWrap>
            </Panel>
          </div>
        );
      }}
    </QueryState>
  );
}
