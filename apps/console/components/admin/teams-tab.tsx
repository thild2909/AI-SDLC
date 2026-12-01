'use client';
/** Teams: create / delete, members (add / remove), team role bindings. */
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, Empty, Section } from '@/components/ui';
import { trpc } from '@/lib/trpc/react';
import { ConfirmButton, QueryState } from './shared';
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

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    create.mutate({ name: String(f.get('name') ?? ''), description: String(f.get('description') ?? '') });
    e.currentTarget.reset();
  }

  return (
    <div className="space-y-6">
      <Section id="h-newteam" title="Create a team">
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-[1fr_2fr_auto]" aria-label="Create team">
          <label className="flex flex-col gap-1">Name <input name="name" required maxLength={120} /></label>
          <label className="flex flex-col gap-1">Description <input name="description" maxLength={1000} /></label>
          <div className="flex items-end"><button className="btn" disabled={create.isPending}>Create</button></div>
        </form>
        <MutationStatus error={create.error} pending={create.isPending} />
      </Section>
      <MutationStatus error={del.error ?? add.error ?? remove.error} pending={del.isPending || add.isPending || remove.isPending} />
      <QueryState q={teams} label="admin.teams.list">
        {(d) => d.items.length === 0 ? <Empty>No teams yet. Teams can also be created by SSO group mappings.</Empty> : (
          <div className="grid gap-4 lg:grid-cols-2">{d.items.map((t) => {
            const memberIds = new Set(t.members.map((m) => m.userId));
            const candidates = (users.data?.items ?? []).filter((u) => !memberIds.has(u.userId) && u.status !== 'deactivated' && u.userId !== me.data?.userId);
            const selfMember = !!me.data?.userId && memberIds.has(me.data.userId);
            return (
              <Section key={t.teamId} id={`h-${t.teamId}`} title={t.name} actions={<ConfirmButton label="Delete" confirmLabel="Delete team" onConfirm={() => del.mutate({ id: t.teamId })} />}>
                {t.description ? <p className="muted mb-2 text-sm">{t.description}</p> : null}
                <h3 className="mb-1 text-sm font-semibold">Members ({t.members.length})</h3>
                {t.members.length === 0 ? <p className="muted text-sm">No members.</p> : (
                  <ul className="mb-3 space-y-1 text-sm">{t.members.map((m) => (
                    <li key={m.userId} className="flex items-center justify-between gap-2">
                      <span>{m.displayName} <span className="muted text-xs">{m.email}</span> {m.source === 'sso' ? <Badge value="sso" tone="info" label="SSO" /> : null} {m.status !== 'active' ? <Badge value={m.status} /> : null}</span>
                      <button type="button" className="btn-ghost" aria-label={`Remove ${m.displayName}`} onClick={() => remove.mutate({ teamId: t.teamId, userId: m.userId })}>Remove</button>
                    </li>
                  ))}</ul>
                )}
                <form className="mb-3 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); const u = pick[t.teamId]; if (u) add.mutate({ teamId: t.teamId, userId: u }); }}>
                  <label className="flex flex-col gap-1 text-sm">Add member
                    <select value={pick[t.teamId] ?? ''} onChange={(e) => setPick({ ...pick, [t.teamId]: e.target.value })}>
                      <option value="">Select a user…</option>
                      {candidates.map((u) => <option key={u.userId} value={u.userId}>{u.displayName}{u.email ? ` (${u.email})` : ''}</option>)}
                    </select>
                  </label>
                  <button className="btn-secondary" disabled={!pick[t.teamId] || add.isPending}>Add</button>
                </form>
                <h3 className="mb-1 text-sm font-semibold">Team roles</h3>
                <RoleEditor subjectKind="team" subjectId={t.teamId} bindings={t.bindings} self={selfMember} />
              </Section>
            );
          })}</div>
        )}
      </QueryState>
    </div>
  );
}
