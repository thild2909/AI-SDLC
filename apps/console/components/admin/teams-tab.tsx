'use client';
/** Teams: create / delete, members (add / remove), team role bindings. */
import { Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, Empty, Panel } from '@/components/ui';
import { trpc } from '@/lib/trpc/react';
import { Avatar, ConfirmButton, Drawer, QueryState } from './shared';
import { RoleEditor } from './users-tab';

export function TeamsTab() {
  const utils = trpc.useUtils();
  const teams = trpc.admin.teams.list.useQuery();
  const users = trpc.admin.users.list.useQuery();
  const me = trpc.admin.me.useQuery();
  const done = () => { void utils.admin.teams.list.invalidate(); void utils.admin.users.list.invalidate(); };
  const create = trpc.admin.teams.create.useMutation({ onSuccess: done });
  const del = trpc.admin.teams.delete.useMutation({ onSuccess: done });
  const add = trpc.admin.teams.addMember.useMutation({ onSuccess: done });
  const remove = trpc.admin.teams.removeMember.useMutation({ onSuccess: done });
  const [pick, setPick] = useState<Record<string, string>>({});
  const [creating, setCreating] = useState(false);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    create.mutate({ name: String(f.get('name') ?? ''), description: String(f.get('description') ?? '') }, { onSuccess: () => setCreating(false) });
    e.currentTarget.reset();
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="muted text-sm">{teams.data ? `${teams.data.items.length} team${teams.data.items.length === 1 ? '' : 's'}` : ''}</p>
        {!creating ? <button type="button" className="btn" onClick={() => setCreating(true)}><Plus className="size-4" aria-hidden />New team</button> : null}
      </div>
      <Drawer open={creating} title="New team" onClose={() => setCreating(false)}>
        <form onSubmit={submit} className="grid gap-4 sm:grid-cols-[1fr_2fr_auto]" aria-label="Create team">
          <label className="flex flex-col gap-1 text-sm">Name <input name="name" required maxLength={120} placeholder="Platform" /></label>
          <label className="flex flex-col gap-1 text-sm">Description <input name="description" maxLength={1000} placeholder="Optional" /></label>
          <div className="flex items-end"><button className="btn" disabled={create.isPending}>Create</button></div>
        </form>
        <MutationStatus error={create.error} pending={create.isPending} />
      </Drawer>
      <MutationStatus error={del.error ?? add.error ?? remove.error} pending={del.isPending || add.isPending || remove.isPending} />
      <QueryState q={teams} label="admin.teams.list">
        {(d) => d.items.length === 0 ? <Empty>No teams yet. SSO group mappings can also create teams.</Empty> : (
          <div className="grid gap-4 xl:grid-cols-2">{d.items.map((t) => {
            const memberIds = new Set(t.members.map((m) => m.userId));
            const candidates = (users.data?.items ?? []).filter((u) => !memberIds.has(u.userId) && u.status !== 'deactivated' && u.userId !== me.data?.userId);
            const selfMember = !!me.data?.userId && memberIds.has(me.data.userId);
            return (
              <Panel key={t.teamId} id={`h-${t.teamId}`} title={t.name} description={t.description || `${t.members.length} member${t.members.length === 1 ? '' : 's'}`}
                actions={<ConfirmButton label="Delete" confirmLabel="Delete team" onConfirm={() => del.mutate({ id: t.teamId })} />}>
                <h3 className="eyebrow mb-2">Members · {t.members.length}</h3>
                {t.members.length === 0 ? <p className="muted text-sm">No members yet.</p> : (
                  <ul className="-mx-2 mb-3">{t.members.map((m) => (
                    <li key={m.userId} className="group flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-sidebar dark:hover:bg-sidebar-dark">
                      <span className="flex min-w-0 items-center gap-3">
                        <Avatar name={m.displayName} />
                        <span className="min-w-0">
                          <span className="flex flex-wrap items-center gap-1.5 text-sm">{m.displayName}{m.source === 'sso' ? <Badge value="sso" tone="info" label="SSO" /> : null}{m.status !== 'active' ? <Badge value={m.status} /> : null}</span>
                          <span className="muted block truncate text-xs">{m.email}</span>
                        </span>
                      </span>
                      <ConfirmButton label="Remove" confirmLabel={`Remove ${m.displayName}`} onConfirm={() => remove.mutate({ teamId: t.teamId, userId: m.userId })} />
                    </li>
                  ))}</ul>
                )}
                <form className="mb-5 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); const u = pick[t.teamId]; if (u) add.mutate({ teamId: t.teamId, userId: u }); }}>
                  <label className="min-w-0 flex-1"><span className="sr-only">Add member to {t.name}</span>
                    <select className="w-full" value={pick[t.teamId] ?? ''} onChange={(e) => setPick({ ...pick, [t.teamId]: e.target.value })}>
                      <option value="">Add a member…</option>
                      {candidates.map((u) => <option key={u.userId} value={u.userId}>{u.displayName}{u.email ? ` (${u.email})` : ''}</option>)}
                    </select>
                  </label>
                  <button className="btn-secondary" disabled={!pick[t.teamId] || add.isPending}>Add</button>
                </form>
                <h3 className="eyebrow mb-2 border-t border-line pt-4 dark:border-line-dark">Team roles</h3>
                <RoleEditor subjectKind="team" subjectId={t.teamId} bindings={t.bindings} self={selfMember} />
              </Panel>
            );
          })}</div>
        )}
      </QueryState>
    </div>
  );
}
