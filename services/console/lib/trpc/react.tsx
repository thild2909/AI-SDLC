'use client';
/**
 * Client-side tRPC (@trpc/react-query). Calls go to the console's own `/api/trpc` proxy, which attaches the session's
 * bearer token server-side (the token never reaches the browser and the CSP keeps `connect-src 'self'`).
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink, loggerLink } from '@trpc/client';
import { createTRPCReact } from '@trpc/react-query';
import { useState, type ReactNode } from 'react';
import superjson from 'superjson';
import type { AppRouter } from './types';

export const trpc = createTRPCReact<AppRouter>();

export function TrpcProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({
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
