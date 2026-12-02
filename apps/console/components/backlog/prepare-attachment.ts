'use client';
/** Browser side of requirement attachments: File → upload input (base64; PDF / Word text extracted by the console server). */
import { defaultSourceKind, needsConsoleExtraction, toBase64, type SourceKind } from '@/lib/backlog';

export interface PreparedAttachment {
  filename: string; contentType?: string; contentBase64: string; sourceKind: SourceKind; extractedText?: string;
  /** Why the text could not be extracted (the file is still attached, without text). */
  warning?: string;
}

export async function prepareAttachment(file: File, sourceKind: SourceKind = defaultSourceKind(file.name)): Promise<PreparedAttachment> {
  const contentBase64 = toBase64(await file.arrayBuffer());
  const base: PreparedAttachment = { filename: file.name, ...(file.type ? { contentType: file.type } : {}), contentBase64, sourceKind };
  if (!needsConsoleExtraction(file.name)) return base;
  try {
    const res = await fetch('/api/backlog/extract', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filename: file.name, contentBase64 }) });
    const body = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
    if (res.ok && body.text) return { ...base, extractedText: body.text };
    return { ...base, warning: `${file.name}: text not extracted (${body.error ?? `HTTP ${res.status}`})` };
  } catch {
    return { ...base, warning: `${file.name}: text not extracted (console unreachable)` };
  }
}

/** Upload input for the platform (drops the client-only warning). */
export const uploadInput = ({ warning: _w, ...a }: PreparedAttachment) => a;
