'use client';
/** Users: list, invite (single-use link shown once), deactivate / reactivate, resend invitation, role editor. */
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, Empty, Mono, Section, TableWrap, Time } from '@/components/ui';
import { bindingLabel, invitationLink, ROLE_OPTIONS, userStatusTone, type RoleOption } from '@/lib/admin';
import { trpc } from '@/lib/trpc/react';
import type { RouterOutputs } from '@/lib/trpc/types';
import { ConfirmButton, QueryState, ShownOnce } from './shared';

type User = RouterOutputs['admin']['users']['list']['items'][number];

export function UsersTab() {
  const utils = trpc.useUtils();
  const users = trpc.admin.users.list.useQuery();
  const me = trpc.admin.me.useQuery();
  const [invited, setInvited] = useState<{ link: string; email: string } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const refresh = () => { void utils.admin.users.list.invalidate(); void utils.admin.teams.list.invalidate(); };
  const invite = trpc.admin.users.invite.useMutation({ onSuccess: (r) => { setInvited({ link: invitationLink(window.location.origin, r.invitationToken), email: r.user.email ?? '' }); refresh(); } });
  const resend = trpc.admin.users.resendInvitation.useMutation({ onSuccess: (r, v) => { const u = users.data?.items.find((x) => x.userId === v.id); setInvited({ link: invitationLink(window.location.origin, r.invitationToken), email: u?.email ?? '' }); refresh(); } });
  const deactivate = trpc.admin.users.deactivate.useMutation({ onSuccess: refresh });
  const reactivate = trpc.admin.users.reactivate.useMutation({ onSuccess: refresh });

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const roles = ROLE_OPTIONS.filter((r) => f.get(`role-${r}`) === 'on').map((role) => ({ role }));
    invite.mutate({ email: String(f.get('email') ?? ''), displayName: String(f.get('displayName') ?? ''), roles });
    e.currentTarget.reset();
  }

  return (
    <div className="space-y-6">
      <Section id="h-invite" title="Invite a user">
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2" aria-label="Invite user">
          <label className="flex flex-col gap-1">E-mail <input name="email" type="email" required autoComplete="off" /></label>
          <label className="flex flex-col gap-1">Display name <input name="displayName" required maxLength={120} /></label>
          <fieldset className="sm:col-span-2">
            <legend className="mb-1 text-sm">Tenant-wide roles</legend>
            <div className="flex flex-wrap gap-3">{ROLE_OPTIONS.map((r) => <label key={r} className="inline-flex items-center gap-1 text-sm"><input type="checkbox" name={`role-${r}`} defaultChecked={r === 'member'} />{r}</label>)}</div>
          </fieldset>
          <div className="flex items-center gap-2 sm:col-span-2"><button className="btn" disabled={invite.isPending}>Send invitation</button><MutationStatus error={invite.error} pending={invite.isPending} /></div>
        </form>
        {invited ? <div className="mt-3"><ShownOnce label={`Invitation link for ${invited.email} (single use, expires in 7 days)`} value={invited.link} onDismiss={() => setInvited(null)} /></div> : null}
      </Section>

      <Section id="h-users" title="Users" actions={users.data ? <span className="muted text-sm">{users.data.items.length} user(s) · {users.data.adminCount} directory admin(s)</span> : null}>
        <MutationStatus error={deactivate.error ?? reactivate.error ?? resend.error} pending={deactivate.isPending || reactivate.isPending || resend.isPending} />
        <QueryState q={users} label="admin.users.list">
          {(d) => d.items.length === 0 ? <Empty>No users in the directory yet. Invite someone above; dev-token and SSO users appear after their first sign-in.</Empty> : (
            <TableWrap label="Users">
              <table className="tbl">
                <thead><tr><th scope="col">User</th><th scope="col">Status</th><th scope="col">Effective roles</th><th scope="col">Teams</th><th scope="col">Last sign-in</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>{d.items.map((u) => (
                  <UserRow key={u.userId} u={u} self={me.data?.userId === u.userId} editing={editing === u.userId} onEdit={() => setEditing(editing === u.userId ? null : u.userId)}
                    onDeactivate={() => deactivate.mutate({ id: u.userId })} onReactivate={() => reactivate.mutate({ id: u.userId })} onResend={() => resend.mutate({ id: u.userId })} busy={deactivate.isPending || reactivate.isPending || resend.isPending} />
                ))}</tbody>
              </table>
            </TableWrap>
          )}
        </QueryState>
      </Section>
    </div>
  );
}

function UserRow({ u, self, editing, onEdit, onDeactivate, onReactivate, onResend, busy }: { u: User; self: boolean; editing: boolean; onEdit: () => void; onDeactivate: () => void; onReactivate: () => void; onResend: () => void; busy: boolean }) {
  return (
    <>
      <tr>
        <td><div className="font-medium">{u.displayName}{self ? <span className="muted"> (you)</span> : null}</div><div className="muted text-xs">{u.kind === 'service_account' ? 'service account' : u.email}</div><Mono>{u.userId}</Mono></td>
        <td><Badge value={u.status} tone={userStatusTone(u.status)} /></td>
        <td className="text-xs">{u.effectiveRoles.join(', ') || <span className="muted">none</span>}</td>
        <td className="text-xs">{u.teams.map((t) => t.name).join(', ') || <span className="muted">—</span>}</td>
        <td><Time iso={u.lastLoginAt} /></td>
        <td className="whitespace-nowrap text-right">
          <button type="button" className="btn-ghost" aria-expanded={editing} onClick={onEdit}>Roles</button>
          {u.status === 'invited' ? <button type="button" className="btn-ghost" disabled={busy} onClick={onResend}>Resend invite</button> : null}
          {u.status === 'deactivated' ? <button type="button" className="btn-ghost" disabled={busy} onClick={onReactivate}>Reactivate</button>
            : !self ? <ConfirmButton label="Deactivate" confirmLabel="Deactivate now" disabled={busy} onConfirm={onDeactivate} /> : null}
        </td>
      </tr>
      {editing ? <tr><td colSpan={6}><RoleEditor subjectKind="user" subjectId={u.userId} bindings={u.bindings} self={self} /></td></tr> : null}
    </>
  );
}

/** Role bindings of a user or team: list with revoke, add role (tenant-wide or on one project). */
export function RoleEditor({ subjectKind, subjectId, bindings, self }: { subjectKind: 'user' | 'team'; subjectId: string; bindings: Array<{ bindingId: string; role: string; projectId: string | null; source: string }>; self?: boolean }) {
  const utils = trpc.useUtils();
  const projects = trpc.projects.list.useQuery();
  const done = () => { void utils.admin.users.list.invalidate(); void utils.admin.teams.list.invalidate(); };
  const grant = trpc.admin.roles.grant.useMutation({ onSuccess: done });
  const revoke = trpc.admin.roles.revoke.useMutation({ onSuccess: done });
  const [role, setRole] = useState<RoleOption>('member');
  const [projectId, setProjectId] = useState('');
  return (
    <div className="space-y-2 rounded-md bg-zinc-50 p-3 dark:bg-zinc-900" aria-label={`Role bindings of ${subjectId}`}>
      {bindings.length === 0 ? <p className="muted text-sm">No direct role bindings.</p> : (
        <ul className="flex flex-wrap gap-2">{bindings.map((b) => (
          <li key={b.bindingId} className="chip inline-flex items-center gap-1 text-xs">{bindingLabel(b)}<span className="muted">({b.source})</span>
            <button type="button" className="btn-ghost px-1" aria-label={`Revoke ${bindingLabel(b)}`} disabled={revoke.isPending} onClick={() => revoke.mutate({ bindingId: b.bindingId })}>×</button>
          </li>
        ))}</ul>
      )}
      {self ? <p className="muted text-xs">You cannot grant roles to yourself (no self-elevation).</p> : (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); grant.mutate({ subjectKind, subjectId, role, ...(projectId ? { projectId } : {}) }); }}>
          <label className="flex flex-col gap-1 text-sm">Role <select value={role} onChange={(e) => setRole(e.target.value as RoleOption)}>{ROLE_OPTIONS.map((r) => <option key={r}>{r}</option>)}</select></label>
          <label className="flex flex-col gap-1 text-sm">Scope
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              <option value="">Tenant-wide</option>
              {(projects.data?.items ?? []).map((p) => <option key={p.projectId} value={p.projectId}>Project {p.name}</option>)}
            </select>
          </label>
          <button className="btn-secondary" disabled={grant.isPending}>Grant</button>
        </form>
      )}
      <MutationStatus error={grant.error ?? revoke.error} pending={grant.isPending || revoke.isPending} />
    </div>
  );
}
