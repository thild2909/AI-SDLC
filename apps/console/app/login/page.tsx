import { Notice, PageHeader } from '@/components/ui';
import { authMode } from '@/lib/auth';
import { first, type SearchParams } from '@/lib/params';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sign in' };

export default async function Login({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const next = first(sp.next) ?? '/';
  const mode = authMode(process.env);
  return (
    <div className="mx-auto max-w-lg">
      <PageHeader title="Sign in" subtitle={`Requested: ${next}`} />
      <div className="card space-y-3 text-sm">
        {mode === 'oidc' ? (
          <>
            <p>The console expects an OIDC access token (issuer {process.env.MSN_OIDC_ISSUER ?? 'MSN_OIDC_ISSUER not set'}) in the <code className="mono">msn_session</code> httpOnly cookie.</p>
            <Notice tone="warn">The OIDC authorization-code + PKCE flow is not implemented yet. For local development set <code className="mono">MSN_CONSOLE_AUTH_MODE=dev</code> and <code className="mono">MSN_DEV_TOKEN</code> (a token from the platform&apos;s <code className="mono">MSN_AUTH_DEV_TOKENS</code>).</Notice>
          </>
        ) : (
          <p>Dev auth mode is active; no sign-in is needed. If you see this page, <code className="mono">MSN_DEV_TOKEN</code> may be missing.</p>
        )}
      </div>
    </div>
  );
}
