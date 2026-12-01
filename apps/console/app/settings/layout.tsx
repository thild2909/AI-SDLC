import { Settings } from 'lucide-react';
import type { ReactNode } from 'react';
import { ModuleHeader } from '@/components/module-page';
import { SettingsTabs } from '@/components/settings/tabs';

export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <ModuleHeader layer="AI Operations & Control" title="Settings" Icon={Settings}
        subtitle="Model providers, the Workspace assistant, connections, policies and identity in one place." />
      <SettingsTabs />
      {children}
    </>
  );
}
