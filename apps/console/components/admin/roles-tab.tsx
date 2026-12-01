'use client';
/** Roles & permissions matrix — rendered from the platform permission table (admin.permissions), never hardcoded here. */
import { Section, TableWrap } from '@/components/ui';
import { trpc } from '@/lib/trpc/react';
import { QueryState } from './shared';

export function RolesTab() {
  const q = trpc.admin.permissions.useQuery();
  return (
    <QueryState q={q} label="admin.permissions">
      {(m) => (
        <div className="space-y-6">
          <Section id="h-roles" title="Roles">
            <dl className="grid gap-2 text-sm sm:grid-cols-[max-content_1fr]">
              {m.roles.map((r) => <div key={r.role} className="contents"><dt className="mono font-semibold">{r.role}</dt><dd>{r.description}</dd></div>)}
            </dl>
            <p className="muted mt-3 text-xs">Roles are bound to users or teams, tenant-wide or on one project. Implications: admin ⊃ lead ⊃ member, admin ⊃ approver.</p>
          </Section>
          <Section id="h-matrix" title="Permission matrix">
            <TableWrap label="Permission matrix">
              <table className="tbl">
                <caption className="sr-only">Which role is allowed each operation (server permission table)</caption>
                <thead><tr><th scope="col">Area</th><th scope="col">Permission</th>{m.roles.map((r) => <th key={r.role} scope="col" className="text-center">{r.role}</th>)}<th scope="col">Guard</th></tr></thead>
                <tbody>{m.permissions.map((p) => (
                  <tr key={p.id}>
                    <td className="text-xs">{p.area}</td>
                    <td><div>{p.label}</div><div className="mono muted text-xs">{p.id}</div></td>
                    {m.roles.map((r) => {
                      const ok = (p.grants as Record<string, boolean>)[r.role];
                      return <td key={r.role} className="text-center" aria-label={`${r.role}: ${ok ? 'allowed' : 'denied'}`}>{ok ? <span className="text-emerald-700 dark:text-emerald-300">✓</span> : <span className="muted">–</span>}</td>;
                    })}
                    <td className="mono text-xs">{p.guard.join(' | ')}</td>
                  </tr>
                ))}</tbody>
              </table>
            </TableWrap>
          </Section>
        </div>
      )}
    </QueryState>
  );
}
