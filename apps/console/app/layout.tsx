import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { AppShell } from '@/components/nav';
import { TrpcProvider } from '@/lib/trpc/react';
import { redirect } from 'next/navigation';
import { getSession, hasStaleSession } from '@/lib/server/session';
import './globals.css';

export const metadata: Metadata = { title: { default: 'MSN AI SDLC', template: '%s · MSN AI SDLC' }, description: 'AI-native engineering workspace for the MSN AI SDLC' };
export const viewport: Viewport = { themeColor: [{ media: '(prefers-color-scheme: light)', color: '#fafafa' }, { media: '(prefers-color-scheme: dark)', color: '#09090b' }] };
// Every page reads the session and the platform at request time: never prerender (no fetch at build time).
export const dynamic = 'force-dynamic';

export default async function RootLayout({ children }: { children: ReactNode }) {
  const session = await getSession();
  // A cookie the platform no longer accepts (expired / revoked): clear it and go to /login instead of a dead UI.
  if (await hasStaleSession()) redirect('/api/auth/expired');
  return (
    <html lang="en">
      <body>
        <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-white focus:p-2 dark:focus:bg-zinc-900">Skip to content</a>
        <TrpcProvider>
          <AppShell subject={session?.subject ?? null} mode={session?.mode ?? null} roles={session?.roles ?? []}>{children}</AppShell>
        </TrpcProvider>
      </body>
    </html>
  );
}
