import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { AppShell } from '@/components/nav';
import { TrpcProvider } from '@/lib/trpc/react';
import { redirect } from 'next/navigation';
import { getSession, hasStaleSession } from '@/lib/server/session';
import './globals.css';

export const metadata: Metadata = { title: { default: 'MSN AI SDLC', template: '%s · MSN AI SDLC' }, description: 'AI-native engineering workspace for the MSN AI SDLC' };
export const viewport: Viewport = { themeColor: [{ media: '(prefers-color-scheme: light)', color: '#101a2b' }, { media: '(prefers-color-scheme: dark)', color: '#080d15' }] };
// Every page reads the session and the platform at request time: never prerender (no fetch at build time).
export const dynamic = 'force-dynamic';

export default async function RootLayout({ children }: { children: ReactNode }) {
  const session = await getSession();
  // A cookie the platform no longer accepts (expired / revoked): clear it and go to /login instead of a dead UI.
  if (await hasStaleSession()) redirect('/api/auth/expired');
  return (
    <html lang="en">
      <body>
        <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-lg focus:bg-canvas focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:shadow-float dark:focus:bg-canvas-dark">Skip to content</a>
        <TrpcProvider>
          <AppShell subject={session?.subject ?? null} mode={session?.mode ?? null} roles={session?.roles ?? []}>{children}</AppShell>
        </TrpcProvider>
      </body>
    </html>
  );
}
