'use client';
/** Settings header + tabs, except on the full-screen settings pages (they bring their own top bar). */
import { Settings } from 'lucide-react';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { ModuleHeader } from '@/components/module-page';
import { SettingsTabs } from './tabs';

/** Settings pages that bring their own top bar instead of the shared header + tabs. None today. */
export const FULL_SCREEN_SETTINGS: string[] = [];

export function SettingsChrome({ children }: { children: ReactNode }) {
  const path = usePathname();
  if (FULL_SCREEN_SETTINGS.includes(path)) return <>{children}</>;
  return (
    <>
      <ModuleHeader layer="AI Operations & Control" title="Settings" Icon={Settings}
        subtitle="Model providers, the Workspace assistant, connections, policies and identity in one place." />
      <SettingsTabs />
      {children}
    </>
  );
}
