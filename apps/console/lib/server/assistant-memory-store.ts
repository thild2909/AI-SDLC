/**
 * Persistence of the assistant's personal memory on the console server (server-only), next to the console settings:
 * MSN_CONSOLE_MEMORY_FILE (default `<cwd>/.data/assistant-memory.json`), keyed `<tenant>:<subject>`. Atomic writes,
 * serialised in-process; one console replica assumed (as for console settings).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { addNote, rejectNote, type MemoryNote } from '../assistant-memory';

export const memoryFile = () => resolve(process.env.MSN_CONSOLE_MEMORY_FILE || resolve(process.cwd(), '.data', 'assistant-memory.json'));

type Db = Record<string, MemoryNote[]>;
let chain: Promise<unknown> = Promise.resolve();
const locked = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn, fn); chain = p.catch(() => undefined); return p; };

async function load(): Promise<Db> {
  try { const raw = JSON.parse(await readFile(memoryFile(), 'utf8')) as { users?: Db }; return raw.users ?? {}; } catch { return {}; }
}
async function save(db: Db): Promise<void> {
  const file = memoryFile();
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ users: db }, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

/** Per tenant + stable principal id (never the display name, which two people can share). */
export const ownerKey = (s: { tenant: string | null; subject: string; principalId?: string | undefined }) => `${s.tenant ?? '-'}:${s.principalId ?? s.subject}`;

export async function listNotes(owner: string): Promise<MemoryNote[]> { return (await load())[owner] ?? []; }

export class MemoryRejected extends Error {}

export function rememberNote(owner: string, text: string): Promise<MemoryNote> {
  const why = rejectNote(text);
  if (why) return Promise.reject(new MemoryRejected(why));
  return locked(async () => {
    const db = await load();
    db[owner] = addNote(db[owner] ?? [], text, `m${randomUUID().slice(0, 8)}`, new Date().toISOString());
    await save(db);
    return db[owner]!.at(-1)!;
  });
}

export function forgetNote(owner: string, id: string): Promise<MemoryNote | null> {
  return locked(async () => {
    const db = await load();
    const hit = (db[owner] ?? []).find((n) => n.id === id) ?? null;
    if (hit) { db[owner] = db[owner]!.filter((n) => n.id !== id); await save(db); }
    return hit;
  });
}
