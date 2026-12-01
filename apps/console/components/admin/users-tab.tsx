'use client';
/** Users: list, invite (single-use link shown once), deactivate / reactivate, resend invitation, role editor. */
import { Search, UserPlus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, Empty, Panel, StatTile, TableWrap, Time } from '@/components/ui';
import { bindingLabel, invitationLink, ROLE_OPTIONS, userStatusTone, type RoleOption } from '@/lib/admin';
import { trpc } from '@/lib/trpc/react';
import type { RouterOutputs } from '@/lib/trpc/types';
import { Avatar, ConfirmButton, Drawer, QueryState, RolePicker, ShownOnce } from './shared';

type User = RouterOutputs['admin']['users']['list']['items'][number];

export function UsersTab() {
  const utils = trpc.useUtils();
  const users = trpc.admin.users.list.useQuery();
  const me = trpc.admin.me.useQuery();
  const [invited, setInvited] = useState<{ link: string; email: string } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<string>('all');
  const refresh = () => { void utils.admin.users.list.invalidate(); void utils.admin.teams.list.invalidate(); };
  const invite = trpc.admin.users.invite.useMutation({ onSuccess: (r) => { setInvited({ link: invitationLink(window.location.origin, r.invitationToken), email: r.user.email ?? '' }); setInviting(false); refresh(); } });
  const resend = trpc.admin.users.resendInvitation.useMutation({ onSuccess: (r, v) => { const u = users.data?.items.find((x) => x.userId === v.id); setInvited({ link: invitationLink(window.location.origin, r.invitationToken), email: u?.email ?? '' }); refresh(); } });
  const deactivate = trpc.admin.users.deactivate.useMutation({ onSuccess: refresh });
  const reactivate = trpc.admin.users.reactivate.useMutation({ onSuccess: refresh });
  const [resetLink, setResetLink] = useState<{ link: string; email: string } | null>(null);
  const resetPassword = trpc.admin.users.resetPassword.useMutation({
    onSuccess: (r, v) => { const u = users.data?.items.find((x) => x.userId === v.id); setResetLink({ link: `${window.location.origin}/login/reset?token=${encodeURIComponent(r.resetToken)}`, email: u?.email ?? '' }); refresh(); },
  });

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const roles = ROLE_OPTIONS.filter((r) => f.get(`role-${r}`) === 'on').map((role) => ({ role }));
    invite.mutate({ email: String(f.get('email') ?? ''), displayName: String(f.get('displayName') ?? ''), roles });
    e.currentTarget.reset();
  }

  const items = users.data?.items ?? [];
  const count = (st: string) => items.filter((u) => u.status === st).length;
  const q = query.trim().toLowerCase();
  const shown = items.filter((u) => (status === 'all' || u.status === status) && (!q || `${u.displayName} ${u.email ?? ''} ${u.userId}`.toLowerCase().includes(q)));
  const FILTERS = [['all', 'All', items.length], ['active', 'Active', count('active')], ['invited', 'Invited', count('invited')], ['deactivated', 'Deactivated', count('deactivated')]] as const;

  return (
    <div className="space-y-6">
      {users.data ? (
        <div className="grid gap-3 sm:grid-cols-4">
          <StatTile label="Users" value={items.length} />
          <StatTile label="Active" value={count('active')} />
          <StatTile label="Invited" value={count('invited')} hint="Waiting to sign in" />
          <StatTile label="Admins" value={users.data.adminCount} />
        </div>
      ) : null}

      <Drawer open={inviting} title="Invite a user" onClose={() => setInviting(false)}>
        <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2" aria-label="Invite user">
          <label className="flex flex-col gap-1 text-sm">E-mail <input name="email" type="email" required autoComplete="off" placeholder="name@company.com" /></label>
          <label className="flex flex-col gap-1 text-sm">Display name <input name="displayName" required maxLength={120} /></label>
          <fieldset className="sm:col-span-2">
            <legend className="mb-2 text-sm">Roles <span className="muted text-xs">(whole tenant)</span></legend>
            <RolePicker name="role" options={ROLE_OPTIONS} defaults={['member']} />
          </fieldset>
          <div className="flex items-center gap-3 sm:col-span-2"><button className="btn" disabled={invite.isPending}>Send invitation</button><MutationStatus error={invite.error} pending={invite.isPending} /></div>
        </form>
      </Drawer>
      {invited ? <ShownOnce label={`Invitation link for ${invited.email}. Single use, valid for 7 days.`} value={invited.link} onDismiss={() => setInvited(null)} /> : null}
      {resetLink ? <ShownOnce label={`Password reset link for ${resetLink.email}. Single use, valid for 24 h. Older links stop working.`} value={resetLink.link} onDismiss={() => setResetLink(null)} /> : null}

      <Panel id="h-users" title="Members" flush
        actions={<>
          <label className="relative"><span className="sr-only">Search users</span>
            <Search className="muted pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2" aria-hidden />
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search" className="w-44 rounded-full py-1.5 pl-8 text-sm" />
          </label>
          {!inviting ? <button type="button" className="btn" onClick={() => setInviting(true)}><UserPlus className="size-4" aria-hidden />Invite user</button> : null}
        </>}>
        <div className="flex flex-wrap gap-1 border-b border-line px-4 py-2 dark:border-line-dark" role="group" aria-label="Filter by status">
          {FILTERS.map(([id, label, n]) => <button key={id} type="button" className="pill" aria-pressed={status === id} onClick={() => setStatus(id)}>{label}<span className="tabular-nums text-zinc-500 dark:text-zinc-400">{n}</span></button>)}
        </div>
        <div className="px-5 empty:hidden"><MutationStatus error={deactivate.error ?? reactivate.error ?? resend.error ?? resetPassword.error} pending={deactivate.isPending || reactivate.isPending || resend.isPending || resetPassword.isPending} /></div>
        <QueryState q={users} label="admin.users.list">
          {() => shown.length === 0 ? <div className="p-5"><Empty>{items.length === 0 ? 'No users yet. Invite someone. SSO users appear after their first sign-in.' : 'No users match.'}</Empty></div> : (
            <TableWrap label="Users">
              <table className="tbl">
                <thead><tr><th scope="col">User</th><th scope="col">Status</th><th scope="col">Roles</th><th scope="col">Teams</th><th scope="col">Password</th><th scope="col">Last sign-in</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>{shown.map((u) => (
                  <UserRow key={u.userId} u={u} self={me.data?.userId === u.userId} editing={editing === u.userId} onEdit={() => setEditing(editing === u.userId ? null : u.userId)}
                    onDeactivate={() => deactivate.mutate({ id: u.userId })} onReactivate={() => reactivate.mutate({ id: u.userId })} onResend={() => resend.mutate({ id: u.userId })}
                    onResetPassword={() => resetPassword.mutate({ id: u.userId })} busy={deactivate.isPending || reactivate.isPending || resend.isPending || resetPassword.isPending} />
                ))}</tbody>
              </table>
            </TableWrap>
          )}
        </QueryState>
      </Panel>
    </div>
  );
}

function UserRow({ u, self, editing, onEdit, onDeactivate, onReactivate, onResend, onResetPassword, busy }: { u: User; self: boolean; editing: boolean; onEdit: () => void; onDeactivate: () => void; onReactivate: () => void; onResend: () => void; onResetPassword: () => void; busy: boolean }) {
  const bot = u.kind === 'service_account';
  return (
    <>
      <tr>
        <td>
          <div className="flex items-center gap-3">
            <Avatar name={u.displayName} bot={bot} />
            <div className="min-w-0">
              <div className="font-medium">{u.displayName}{self ? <span className="muted font-normal"> (you)</span> : null}</div>
              <div className="muted truncate text-xs" title={u.userId}>{bot ? 'Service account' : u.email}</div>
            </div>
          </div>
        </td>
        <td><Badge value={u.status} tone={userStatusTone(u.status)} /></td>
        <td>{u.effectiveRoles.length ? <div className="flex flex-wrap gap-1">{u.effectiveRoles.map((r) => <span key={r} className="rounded-md bg-bubble px-1.5 py-0.5 text-xs dark:bg-bubble-dark">{r}</span>)}</div> : <span className="muted text-xs">none</span>}</td>
        <td className="text-xs">{u.teams.map((t) => t.name).join(', ') || <span className="muted">-</span>}</td>
        <td className="text-xs">
          {bot ? <span className="muted">-</span>
            : u.password.lockedUntil ? <span title={`Locked until ${u.password.lockedUntil}`}><Badge value="locked" tone="bad" /></span>
              : u.password.hasPassword ? <span title={u.password.changedAt ? `Changed ${u.password.changedAt}` : undefined}>Set</span> : <span className="muted">Not set</span>}
        </td>
        <td className="text-xs"><Time iso={u.lastLoginAt} /></td>
        <td className="whitespace-nowrap text-right">
          <button type="button" className="btn-ghost" aria-expanded={editing} onClick={onEdit}>{editing ? 'Done' : 'Roles'}</button>
          {u.status === 'active' && u.kind === 'human' ? <ConfirmButton label={u.password.lockedUntil ? 'Unlock' : 'Reset password'} confirmLabel="Send reset link" danger={false} disabled={busy} onConfirm={onResetPassword} /> : null}
          {u.status === 'invited' ? <button type="button" className="btn-ghost" disabled={busy} onClick={onResend}>Resend</button> : null}
          {u.status === 'deactivated' ? <button type="button" className="btn-ghost" disabled={busy} onClick={onReactivate}>Reactivate</button>
            : !self ? <ConfirmButton label="Deactivate" confirmLabel="Deactivate now" disabled={busy} onConfirm={onDeactivate} /> : null}
        </td>
      </tr>
      {editing ? <tr><td colSpan={7} className="bg-sidebar dark:bg-sidebar-dark"><RoleEditor subjectKind="user" subjectId={u.userId} bindings={u.bindings} self={self} /></td></tr> : null}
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
    <div className="space-y-3 py-1" aria-label={`Role bindings of ${subjectId}`}>
      {bindings.length === 0 ? <p className="muted text-sm">No roles given directly.</p> : (
        <ul className="flex flex-wrap gap-2">{bindings.map((b) => (
          <li key={b.bindingId} className="inline-flex items-center gap-1 rounded-full border border-line bg-white py-0.5 pl-3 pr-1 text-xs dark:border-line-dark dark:bg-canvas-dark">{bindingLabel(b)}<span className="muted">· {b.source}</span>
            <ConfirmButton label="×" confirmLabel={self && /admin/.test(bindingLabel(b)) ? 'Revoke your own admin role' : `Revoke ${bindingLabel(b)}`} disabled={revoke.isPending} onConfirm={() => revoke.mutate({ bindingId: b.bindingId })} />
          </li>
        ))}</ul>
      )}
      {self ? <p className="muted text-xs">You cannot give roles to yourself.</p> : (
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
