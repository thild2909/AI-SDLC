'use client';
/** My account: profile, roles & permissions, password, own sessions (platform tRPC `admin.me*` self-service). */
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, Empty, KeyValues, Mono, Notice, Section, TableWrap, Time } from '@/components/ui';
import { trpc } from '@/lib/trpc/react';
import { ConfirmButton, QueryState } from '@/components/admin/shared';

export function AccountView({ justReset }: { justReset: boolean }) {
  const me = trpc.admin.me.useQuery();
  const sec = trpc.admin.mySecurity.useQuery(undefined, { retry: false });
  const session = me.data?.credential === 'session';
  return (
    <div className="space-y-8">
      {justReset ? <Notice tone="ok">Your password was set and your other sessions were signed out.</Notice> : null}
      <QueryState q={me} label="admin.me">
        {(m) => (
          <Section id="h-access" title="Access">
            <div className="panel p-4">
              <KeyValues items={[
                ['Organization', <Mono key="t">{m.tenantId}</Mono>],
                ['Signed in as', <span key="s">{m.displayName}{m.email ? <span className="muted"> · {m.email}</span> : null}</span>],
                ['Credential', m.credential ?? '—'],
                ['Session expires', <Time key="e" iso={m.sessionExpiresAt} />],
                ['Tenant-wide roles', m.roles.length ? m.roles.join(', ') : <span key="r" className="muted">none</span>],
                ['Project roles', Object.keys(m.projectRoles).length ? Object.entries(m.projectRoles).map(([p, rs]) => `${p}: ${(rs as string[]).join(', ')}`).join(' · ') : <span key="p" className="muted">none</span>],
              ]} />
              <details className="mt-3 text-sm">
                <summary className="cursor-pointer">What you can do ({m.permissions.length} permissions)</summary>
                <ul className="mono mt-2 grid gap-1 sm:grid-cols-2">{m.permissions.map((p) => <li key={p}>{p}</li>)}</ul>
              </details>
            </div>
          </Section>
        )}
      </QueryState>

      {sec.error ? (
        <Notice tone="info">Profile, password and sessions are managed for directory users signed in to the console. Your current credential ({me.data?.credential ?? 'unknown'}) has no directory account.</Notice>
      ) : (
        <>
          <ProfileForm />
          {session ? <PasswordForm /> : null}
          {session ? <Sessions /> : null}
        </>
      )}
    </div>
  );
}

function ProfileForm() {
  const utils = trpc.useUtils();
  const sec = trpc.admin.mySecurity.useQuery();
  const [ok, setOk] = useState(false);
  const save = trpc.admin.updateMyProfile.useMutation({ onSuccess: () => { setOk(true); void utils.admin.mySecurity.invalidate(); void utils.admin.me.invalidate(); } });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setOk(false);
    save.mutate({ displayName: String(f.get('displayName') ?? '').trim(), title: String(f.get('title') ?? ''), timezone: String(f.get('timezone') ?? '') });
  }
  return (
    <Section id="h-profile" title="Profile">
      <QueryState q={sec} label="admin.mySecurity">
        {(s) => {
          const profile = (s.user as { profile?: { title?: string; timezone?: string } }).profile ?? {};
          return (
            <form onSubmit={submit} className="panel grid gap-3 p-4 text-sm sm:grid-cols-3" aria-label="Profile">
              <label className="flex flex-col gap-1">Display name <input name="displayName" required maxLength={120} defaultValue={s.user.displayName} /></label>
              <label className="flex flex-col gap-1">Title <input name="title" maxLength={120} defaultValue={profile.title ?? ''} /></label>
              <label className="flex flex-col gap-1">Time zone <input name="timezone" maxLength={64} placeholder="Asia/Ho_Chi_Minh" defaultValue={profile.timezone ?? ''} /></label>
              <p className="muted text-xs sm:col-span-3">E-mail <span className="mono">{s.user.email}</span> and roles are managed by your administrator.</p>
              <div className="flex items-center gap-3 sm:col-span-3"><button className="btn" disabled={save.isPending}>Save profile</button><MutationStatus error={save.error} pending={save.isPending} success={ok ? 'Saved.' : null} /></div>
            </form>
          );
        }}
      </QueryState>
    </Section>
  );
}

function PasswordForm() {
  const utils = trpc.useUtils();
  const sec = trpc.admin.mySecurity.useQuery();
  const [mismatch, setMismatch] = useState(false);
  const [ok, setOk] = useState(false);
  const change = trpc.admin.changeMyPassword.useMutation({ onSuccess: () => { setOk(true); void utils.admin.mySecurity.invalidate(); void utils.admin.mySessions.invalidate(); } });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const next = String(f.get('newPassword') ?? '');
    setOk(false);
    if (next !== String(f.get('confirm') ?? '')) { setMismatch(true); return; }
    setMismatch(false);
    const current = String(f.get('currentPassword') ?? '');
    change.mutate({ ...(current ? { currentPassword: current } : {}), newPassword: next }, { onSuccess: () => form.reset() });
  }
  return (
    <Section id="h-password" title="Password">
      <QueryState q={sec} label="admin.mySecurity">
        {(s) => !s.canChangePassword ? (
          <Empty>Password sign-in is disabled for your organization; sign in with SSO.</Empty>
        ) : (
          <form onSubmit={submit} className="panel grid gap-3 p-4 text-sm sm:grid-cols-3" aria-label="Change password">
            <input type="email" name="username" value={s.user.email ?? ''} autoComplete="username" readOnly hidden />
            <p className="muted text-xs sm:col-span-3">
              {s.hasPassword ? <>Last changed <Time iso={s.passwordChangedAt} />. Changing it signs out your other sessions.</> : 'You have no password yet: set one to sign in with your e-mail next time.'} At least {s.minPasswordLength} characters.
            </p>
            {s.hasPassword ? <label className="flex flex-col gap-1">Current password <input name="currentPassword" type="password" required autoComplete="current-password" maxLength={256} /></label> : null}
            <label className="flex flex-col gap-1">New password <input name="newPassword" type="password" required minLength={s.minPasswordLength} maxLength={256} autoComplete="new-password" /></label>
            <label className="flex flex-col gap-1">Confirm new password <input name="confirm" type="password" required minLength={s.minPasswordLength} maxLength={256} autoComplete="new-password" /></label>
            <div className="flex items-center gap-3 sm:col-span-3">
              <button className="btn" disabled={change.isPending}>{s.hasPassword ? 'Change password' : 'Set password'}</button>
              {mismatch ? <p role="alert" className="text-sm text-red-700 dark:text-red-300">The two new passwords do not match.</p> : null}
              <MutationStatus error={change.error} pending={change.isPending} success={ok ? 'Password updated. Other sessions were signed out.' : null} />
            </div>
          </form>
        )}
      </QueryState>
    </Section>
  );
}

function Sessions() {
  const utils = trpc.useUtils();
  const q = trpc.admin.mySessions.useQuery();
  const refresh = () => { void utils.admin.mySessions.invalidate(); };
  const revoke = trpc.admin.revokeMySession.useMutation({ onSuccess: refresh });
  const others = trpc.admin.revokeMyOtherSessions.useMutation({ onSuccess: refresh });
  return (
    <Section id="h-sessions" title="Sessions" actions={<ConfirmButton label="Sign out other sessions" confirmLabel="Sign out all others" disabled={others.isPending} onConfirm={() => others.mutate()} />}>
      <MutationStatus error={revoke.error ?? others.error} pending={revoke.isPending || others.isPending} success={others.data ? `${others.data.revoked} session(s) signed out.` : null} />
      <QueryState q={q} label="admin.mySessions">
        {(d) => (
          <div className="card"><TableWrap label="Your sessions"><table className="tbl">
            <thead><tr><th scope="col">Device</th><th scope="col">Method</th><th scope="col">Started</th><th scope="col">Last active</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{d.items.map((s) => {
              const active = !s.revokedAt && new Date(s.expiresAt).getTime() > Date.now();
              return (
                <tr key={s.sessionId}>
                  <td className="max-w-xs"><span className="line-clamp-2 text-xs">{s.userAgent ?? 'unknown'}</span>{s.current ? <span className="ml-1"><Badge value="this device" tone="ok" /></span> : null}</td>
                  <td>{s.authMethod}</td><td><Time iso={s.createdAt} /></td><td><Time iso={s.lastSeenAt} /></td>
                  <td>{active ? 'active' : <span className="muted">{s.revokedReason ?? 'expired'}</span>}</td>
                  <td className="text-right">
                    {active ? (s.current
                      ? <form method="post" action="/api/auth/logout"><button className="btn-ghost">Sign out</button></form>
                      : <button type="button" className="btn-ghost" disabled={revoke.isPending} onClick={() => revoke.mutate({ sessionId: s.sessionId })}>Revoke</button>) : null}
                  </td>
                </tr>
              );
            })}</tbody>
          </table></TableWrap></div>
        )}
      </QueryState>
    </Section>
  );
}
