/**
 * Server-side tRPC caller over HTTP (server components). Each request builds a client bound to the caller's session,
 * so the platform authorises with the user's own token. No fetch happens at build time: every page is dynamic.
 */
import { createTRPCClient, httpBatchLink } from '@trpc/client';
import superjson from 'superjson';
import { readEnv } from '../env';
import type { AppRouter } from '../trpc/types';
import { bearer } from './session';

export type ServerApi = ReturnType<typeof createTRPCClient<AppRouter>>;

export async function api(): Promise<ServerApi> {
  const env = readEnv();
  const auth = await bearer();
  return createTRPCClient<AppRouter>({
    links: [httpBatchLink({
      url: `${env.MSN_PLATFORM_URL}/trpc`,
      transformer: superjson,
      headers: () => (auth ? { authorization: auth } : {}),
      fetch: (url, init) => fetch(url, { ...(init as RequestInit), cache: 'no-store', signal: AbortSignal.timeout(env.MSN_UPSTREAM_TIMEOUT_MS) }),
    })],
  });
}

export { settle } from '../errors';
