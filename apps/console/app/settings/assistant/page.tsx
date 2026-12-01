import { AssistantSettingsForm } from '@/components/settings/assistant-form';
import { Notice } from '@/components/ui';
import { isAdmin } from '@/lib/auth';
import { readSettings, settingsFile } from '@/lib/server/console-settings';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Workspace assistant · Settings' };

export default async function AssistantSettingsPage() {
  const [session, settings] = await Promise.all([getSession(), readSettings()]);
  const keyPresent = !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
  return (
    <div className="space-y-4">
      <p className="muted max-w-3xl text-sm">How the AI in the Workspace chat behaves. Changes apply to the next message; no restart needed.</p>
      {!keyPresent ? <Notice tone="warn">The console server has no Claude credential (<code className="mono">ANTHROPIC_API_KEY</code>), so the Workspace chat will report "Claude is not configured". Set it in the console's environment (or point <code className="mono">ANTHROPIC_BASE_URL</code> at the model gateway).</Notice> : null}
      <AssistantSettingsForm initial={settings} canEdit={isAdmin(session)} />
      <p className="muted text-xs">Stored on the console server in <code className="mono">{settingsFile()}</code> (override with <code className="mono">MSN_CONSOLE_SETTINGS_FILE</code>).</p>
    </div>
  );
}
