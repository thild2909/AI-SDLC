import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { Nav } from '@/components/nav';
import { TrpcProvider } from '@/lib/trpc/react';
import { getSession } from '@/lib/server/session';
import './globals.css';

export const metadata: Metadata = { title: { default: 'MSN AI SDLC', template: '%s · MSN AI SDLC' }, description: 'MSN AI SDLC console' };
export const viewport: Viewport = { themeColor: [{ media: '(prefers-color-scheme: light)', color: '#f8fafc' }, { media: '(prefers-color-scheme: dark)', color: '#020617' }] };
// Every page reads the session and the platform at request time: never prerender (no fetch at build time).
export const dynamic = 'force-dynamic';

export default async function RootLayout({ children }: { children: ReactNode }) {
  const session = await getSession();
  return (
    <html lang="en">
      <body>
        <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-white focus:p-2 dark:focus:bg-slate-900">Skip to content</a>
        <TrpcProvider>
          <div className="md:flex">
            <Nav subject={session?.subject ?? null} mode={session?.mode ?? null} roles={session?.roles ?? []} />
            <main id="main" className="mx-auto w-full min-w-0 max-w-7xl flex-1 p-4 md:p-8">{children}</main>
          </div>
        </TrpcProvider>
      </body>
    </html>
  );
}
