/** 403 screen for pages the signed-in user's roles do not cover (the APIs behind them refuse the same callers). */
import { ArrowLeft, ShieldAlert } from 'lucide-react';
import Link from 'next/link';

export function Forbidden({ title = 'You do not have access', need, roles }: { title?: string; need: string | null; roles: readonly string[] | undefined }) {
  return (
    <section role="alert" aria-labelledby="h-403" className="panel mx-auto mt-6 max-w-md p-8 text-center">
      <span className="icon-tile mx-auto"><ShieldAlert className="size-5 text-red-600" aria-hidden="true" /></span>
      <h2 id="h-403" className="mt-4 text-lg">{title}</h2>
      <p className="muted mt-1 text-sm">
        {need ? <>This page needs the <span className="mono">{need}</span> role. </> : null}
        Your roles: <span className="mono">{roles?.length ? roles.join(', ') : 'none'}</span>. Ask a tenant admin for access.
      </p>
      <div className="mt-5 flex justify-center gap-2">
        <Link className="btn" href="/"><ArrowLeft className="size-4" aria-hidden />Back to the overview</Link>
        <Link className="btn-secondary" href="/account">My roles</Link>
      </div>
    </section>
  );
}
