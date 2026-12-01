import { Settings } from 'lucide-react';
import type { ReactNode } from 'react';
import { ModuleHeader } from '@/components/module-page';
import { SettingsTabs } from '@/components/settings/tabs';

export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <ModuleHeader layer="AI Operations & Control" title="Settings" Icon={Settings}
        subtitle="Every configurable part of the MSN AI SDLC in one place: AI model providers and keys, the Workspace assistant, platform connections, policies, identity and integrations." />
      <SettingsTabs />
      {children}
    </>
  );
}
