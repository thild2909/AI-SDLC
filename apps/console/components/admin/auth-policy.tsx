'use client';
/** Sign-in policy: password sign-in on/off, minimum length, lockout (admin.sso.manage). */
import { useEffect, useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Panel } from '@/components/ui';
import { trpc } from '@/lib/trpc/react';
import { QueryState } from './shared';

export function AuthPolicyCard() {
  const utils = trpc.useUtils();
  const q = trpc.admin.sso.authPolicy.useQuery();
  const put = trpc.admin.sso.putAuthPolicy.useMutation({ onSuccess: () => { void utils.admin.sso.authPolicy.invalidate(); setSaved(true); } });
  const [saved, setSaved] = useState(false);
  const [enabled, setEnabled] = useState(true);
  useEffect(() => { if (q.data) setEnabled(q.data.passwordLogin); }, [q.data?.version]); // eslint-disable-line react-hooks/exhaustive-deps

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setSaved(false);
    put.mutate({
      passwordLogin: enabled, minPasswordLength: Number(f.get('minLength')), lockoutThreshold: Number(f.get('threshold')),
      lockoutSec: Number(f.get('lockoutMin')) * 60, expectedVersion: q.data?.version ?? 0,
    });
  }

  return (
    <Panel id="h-auth-policy" title="Password sign-in" description="Users set their own password from an invitation or reset link.">
      <QueryState q={q} label="admin.sso.authPolicy">
        {(p) => (
          <form onSubmit={submit} className="space-y-5 text-sm" aria-label="Sign-in policy">
            <label className="flex cursor-pointer items-start justify-between gap-4">
              <span><span className="font-medium">Allow e-mail and password</span><span className="muted block text-xs">To turn this off, enable SSO first.</span></span>
              <span className="relative inline-flex shrink-0">
                <input type="checkbox" role="switch" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="peer sr-only" />
                <span aria-hidden className="h-6 w-10 rounded-full bg-zinc-300 transition-colors peer-checked:bg-ink peer-focus-visible:ring-2 peer-focus-visible:ring-brand-500 dark:bg-zinc-600 dark:peer-checked:bg-white" />
                <span aria-hidden className="absolute left-0.5 top-0.5 size-5 rounded-full bg-white shadow transition-transform peer-checked:translate-x-4 dark:peer-checked:bg-ink" />
              </span>
            </label>
            <div className={`grid gap-4 sm:grid-cols-3 ${enabled ? '' : 'opacity-60'}`}>
              <label className="flex flex-col gap-1">Minimum length <input name="minLength" type="number" min={8} max={128} defaultValue={p.minPasswordLength} required /></label>
              <label className="flex flex-col gap-1">Lock after failed tries <input name="threshold" type="number" min={3} max={50} defaultValue={p.lockoutThreshold} required /></label>
              <label className="flex flex-col gap-1">Lock for (minutes) <input name="lockoutMin" type="number" min={1} max={1440} defaultValue={Math.round(p.lockoutSec / 60)} required /></label>
            </div>
            <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4 dark:border-line-dark">
              <button className="btn" disabled={put.isPending}>Save</button>
              <MutationStatus error={put.error} pending={put.isPending} success={saved ? 'Saved.' : null} />
              <span className="muted ml-auto text-xs">{p.version ? `v${p.version}, changed by ${p.updatedBy}` : 'Defaults, never changed'}</span>
            </div>
          </form>
        )}
      </QueryState>
    </Panel>
  );
}
