'use client';
/**
 * Client-side tRPC (@trpc/react-query). Calls go to the console's own `/api/trpc` proxy, which attaches the session's
 * bearer token server-side (the token never reaches the browser and the CSP keeps `connect-src 'self'`).
 */
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink, loggerLink } from '@trpc/client';
import { createTRPCReact } from '@trpc/react-query';
import { useState, type ReactNode } from 'react';
import superjson from 'superjson';
import type { AppRouter } from './types';

export const trpc = createTRPCReact<AppRouter>();

let redirecting = false;
function onAuthError(err: unknown) {
  if (redirecting || (err as { data?: { code?: string } | null }).data?.code !== 'UNAUTHORIZED') return;
  redirecting = true;
  window.location.assign(`/api/auth/expired?next=${encodeURIComponent(window.location.pathname)}`);
}

export function TrpcProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({
    // The platform rejected the session (expired / revoked): clear it and go to /login.
    queryCache: new QueryCache({ onError: onAuthError }),
    mutationCache: new MutationCache({ onError: onAuthError }),
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        refetchOnWindowFocus: false,
        // auth / permission / validation errors are not retried
        retry: (count, err) => {
          const code = (err as { data?: { code?: string } | null }).data?.code;
          return count < 2 && !['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'BAD_REQUEST', 'UNPROCESSABLE_CONTENT'].includes(code ?? '');
        },
      },
    },
  }));
  const [client] = useState(() => trpc.createClient({
    links: [
      loggerLink({ enabled: (op) => process.env.NODE_ENV === 'development' && op.direction === 'down' && op.result instanceof Error }),
      httpBatchLink({ url: '/api/trpc', transformer: superjson, maxURLLength: 4000 }),
    ],
  }));
  return (
    <trpc.Provider client={client} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </trpc.Provider>
  );
}
