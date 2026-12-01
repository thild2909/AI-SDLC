'use client';
/**
 * Admin editor for the bundle's typed parameters. The platform validates against `PolicySettings` (zod) and applies
 * optimistic concurrency on `expectedVersion`; this form only checks that the text is a JSON object.
 */
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { canonicalJson } from '@/lib/format-json';
import { trpc } from '@/lib/trpc/react';

export function PolicySettingsForm({ bundle, settings, version }: { bundle: string; settings: unknown; version: number }) {
  const router = useRouter();
  const initial = JSON.stringify(settings, null, 2);
  const [text, setText] = useState(initial);
  const [parseError, setParseError] = useState<string | null>(null);
  // After a publish (or someone else's), show the server's current settings for the new version.
  useEffect(() => { setText(initial); setParseError(null); }, [version]); // eslint-disable-line react-hooks/exhaustive-deps
  // Dirty = the JSON differs from the saved settings (formatting and key order do not count).
  const dirty = canonicalJson(text) !== canonicalJson(initial);
  const put = trpc.policies.putSettings.useMutation({ onSuccess: () => router.refresh() });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (err) { setParseError(err instanceof Error ? err.message : 'invalid JSON'); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { setParseError('settings must be a JSON object'); return; }
    setParseError(null);
    put.mutate({ bundle, settings: { settings: parsed as Record<string, unknown>, expectedVersion: version } });
  }
  return (
    <form onSubmit={submit} className="space-y-2" aria-label="Edit policy settings">
      <label className="flex flex-col gap-1">Settings JSON (version {version})
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={18} spellCheck={false} className="font-mono text-xs" aria-invalid={!!parseError} aria-describedby="settings-err" />
      </label>
      {parseError ? <p id="settings-err" role="alert" className="text-sm text-red-700 dark:text-red-300">{parseError}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn" disabled={put.isPending || !dirty}>Publish settings v{version + 1}</button>
        <button type="button" className="btn-secondary" onClick={() => { setText(initial); setParseError(null); }} disabled={text === initial}>Reset</button>
        <MutationStatus error={put.error} pending={put.isPending} success={put.data ? `Published settings v${put.data.settingsVersion}` : null} />
      </div>
    </form>
  );
}
