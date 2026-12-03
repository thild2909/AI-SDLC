import type { Metadata, Viewport } from 'next';
import { Geist_Mono, Inter } from 'next/font/google';
import type { ReactNode } from 'react';
import { AppShell } from '@/components/nav';
import { TrpcProvider } from '@/lib/trpc/react';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getSession, hasStaleSession } from '@/lib/server/session';
import { THEME_BOOT_SCRIPT } from '@/lib/theme-boot';
import './globals.css';

export const metadata: Metadata = { title: { default: 'MSN AI SDLC', template: '%s · MSN AI SDLC' }, description: 'AI-native engineering workspace for the MSN AI SDLC' };
export const viewport: Viewport = { themeColor: '#f4f4f5' };
// Self-hosted by next/font at build time (no request to Google at runtime; CSP font-src 'self' holds).
const inter = Inter({ subsets: ['latin', 'latin-ext', 'vietnamese'], variable: '--font-inter', display: 'swap' });
const geistMono = Geist_Mono({ subsets: ['latin'], variable: '--font-geist-mono', display: 'swap' });
// Every page reads the session and the platform at request time: never prerender (no fetch at build time).
export const dynamic = 'force-dynamic';

export default async function RootLayout({ children }: { children: ReactNode }) {
  const session = await getSession();
  // Per-request CSP nonce (middleware.ts): the inline theme boot script must carry it or the strict CSP blocks it.
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  // A cookie the platform no longer accepts (expired / revoked): clear it and go to /login instead of a dead UI.
  if (await hasStaleSession()) redirect('/api/auth/expired');
  // Workspace conversations are stored per tenant + user in this browser; the sidebar's Pinned projects read the same store.
  const owner = `${session?.tenant ?? '-'}:${session?.principalId ?? session?.subject ?? 'anonymous'}`;
  return (
    // `.dark` is set by the boot script before paint (light / dark / system preference, lib/theme.ts).
    <html lang="en" suppressHydrationWarning className={`${inter.variable} ${geistMono.variable}`}>
      <head><script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} /></head>
      <body>
        <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-lg focus:bg-canvas focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:shadow-float dark:focus:bg-canvas-dark">Skip to content</a>
        <TrpcProvider>
          <AppShell owner={owner} subject={session?.subject ?? null} mode={session?.mode ?? null} roles={session?.roles ?? []}>{children}</AppShell>
        </TrpcProvider>
      </body>
    </html>
  );
}
