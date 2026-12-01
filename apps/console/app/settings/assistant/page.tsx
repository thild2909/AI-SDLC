import { AssistantSettingsForm } from '@/components/settings/assistant-form';
import { PersonalMemory } from '@/components/settings/personal-memory';
import { listNotes, ownerKey } from '@/lib/server/assistant-memory-store';
import { Notice } from '@/components/ui';
import { isAdmin } from '@/lib/auth';
import { readSettings, settingsFile } from '@/lib/server/console-settings';
import { assistantKeyStatus } from '@/lib/server/settings-status';
import { ASSISTANT_PROVIDER_SPECS } from '@/lib/settings-assistant';
import { getSession, getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Workspace assistant · Settings' };

export default async function AssistantSettingsPage() {
  const [session, settings, verified] = await Promise.all([getSession(), readSettings(), getVerifiedSession()]);
  const keys = await assistantKeyStatus();
  const active = ASSISTANT_PROVIDER_SPECS[settings.assistant.provider];
  return (
    <div className="space-y-4">
      <p className="muted max-w-3xl text-sm">How the AI in the Workspace chat behaves. Changes apply to the next message; no restart needed.</p>
      {!keys[active.id].ok ? <Notice tone="warn">The assistant uses <strong>{active.label}</strong> but has no key: {keys[active.id].source}. The Workspace chat cannot answer until one is configured, or switch provider below.</Notice> : null}
      <AssistantSettingsForm initial={settings} canEdit={isAdmin(session)} keys={keys} />
      {verified ? <PersonalMemory initial={await listNotes(ownerKey(verified)).catch(() => [])} enabled={settings.assistant.personalMemory} /> : null}
      <p className="muted text-xs">Stored on the console server in <code className="mono">{settingsFile()}</code> (override with <code className="mono">MSN_CONSOLE_SETTINGS_FILE</code>).</p>
    </div>
  );
}
