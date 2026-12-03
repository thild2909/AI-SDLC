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

/** Full screen: the shell drops its header / padding and the settings layout its tabs for this page (nav.tsx, settings-chrome.tsx). */
export default async function AssistantSettingsPage() {
  const [session, settings, verified] = await Promise.all([getSession(), readSettings(), getVerifiedSession()]);
  const keys = await assistantKeyStatus();
  const active = ASSISTANT_PROVIDER_SPECS[settings.assistant.provider];
  const notes = verified ? await listNotes(ownerKey(verified)).catch(() => []) : null;
  return (
    <AssistantSettingsForm initial={settings} canEdit={isAdmin(session)} keys={keys}
      warning={!keys[active.id].ok ? <Notice tone="warn">The assistant uses <strong>{active.label}</strong> but has no key: {keys[active.id].source}. The Workspace chat cannot answer until one is configured, or switch provider below.</Notice> : null}
      footnote={<>Stored on the console server in <code className="mono">{settingsFile()}</code> (override with <code className="mono">MSN_CONSOLE_SETTINGS_FILE</code>).</>}>
      {notes ? <PersonalMemory initial={notes} enabled={settings.assistant.personalMemory} /> : null}
    </AssistantSettingsForm>
  );
}
