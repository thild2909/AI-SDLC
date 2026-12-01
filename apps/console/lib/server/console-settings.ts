/**
 * Console-owned settings (non-secret), persisted as JSON on the console server (server-only).
 * File: MSN_CONSOLE_SETTINGS_FILE (default `<cwd>/.data/console-settings.json`). Writes are atomic (tmp + rename) and
 * use optimistic concurrency (`expectedVersion`). One console replica is assumed; with several replicas point the file at
 * shared storage or move these settings to the platform.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { AssistantSettingsSchema, defaultAssistantSettings, type AssistantSettings, type StoredSettings } from '../settings-assistant';

export const settingsFile = () => resolve(process.env.MSN_CONSOLE_SETTINGS_FILE || resolve(process.cwd(), '.data', 'console-settings.json'));

export class SettingsConflict extends Error { constructor(readonly current: number) { super(`settings changed (now version ${current}); reload and retry`); } }

let chain: Promise<unknown> = Promise.resolve();
/** Serialise writers in this process. */
const locked = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn, fn); chain = p.catch(() => undefined); return p; };

export async function readSettings(): Promise<StoredSettings> {
  const defaults = defaultAssistantSettings(process.env);
  try {
    const raw = JSON.parse(await readFile(settingsFile(), 'utf8')) as Partial<StoredSettings>;
    // Missing fields (older files) fall back to defaults; invalid files fall back entirely.
    const merged = AssistantSettingsSchema.safeParse({ ...defaults, ...(raw.assistant ?? {}) });
    return { version: Number(raw.version) || 0, updatedAt: raw.updatedAt ?? null, updatedBy: raw.updatedBy ?? null, assistant: merged.success ? merged.data : defaults };
  } catch {
    return { version: 0, updatedAt: null, updatedBy: null, assistant: defaults };
  }
}

export async function writeAssistantSettings(next: AssistantSettings, expectedVersion: number, actor: string): Promise<StoredSettings> {
  const valid = AssistantSettingsSchema.parse(next);
  return locked(async () => {
    const cur = await readSettings();
    if (cur.version !== expectedVersion) throw new SettingsConflict(cur.version);
    const out: StoredSettings = { version: cur.version + 1, updatedAt: new Date().toISOString(), updatedBy: actor, assistant: valid };
    const file = settingsFile();
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
    await rename(tmp, file);
    return out;
  });
}
