'use client';
/** Composer attachments: read files / screenshots in the browser into `ChatAttachment`s (base64 or text). */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ATTACHMENT_LIMITS, DOCUMENT_FILE_RE, IMAGE_TYPES, attachmentError, attachmentKind, attachmentsError, type ChatAttachment } from '@/lib/chat';
import { uid } from './types';

export interface PendingAttachment extends ChatAttachment {
  id: string;
  /** Object URL for image thumbnails (revoke with `releaseAttachment`). */
  previewUrl?: string | undefined;
}

/** Metadata kept on a sent message (content is never persisted to localStorage). */
export type AttachmentMeta = Pick<ChatAttachment, 'name' | 'mediaType' | 'size' | 'kind'>;
export const toMeta = ({ name, mediaType, size, kind }: ChatAttachment): AttachmentMeta => ({ name, mediaType, size, kind });
export const toWire = ({ name, mediaType, size, kind, data, text }: PendingAttachment): ChatAttachment => ({ name, mediaType, size, kind, ...(data !== undefined ? { data } : {}), ...(text !== undefined ? { text } : {}) });

export function releaseAttachment(a: PendingAttachment) { if (a.previewUrl) URL.revokeObjectURL(a.previewUrl); }

function base64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const s = String(r.result); resolve(s.slice(s.indexOf(',') + 1)); };
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(file);
  });
}

/** Browsers often report '' for code files; fall back to a type derived from the extension. */
function mediaTypeOf(f: File): string {
  if (f.type) return f.type;
  if (/\.pdf$/i.test(f.name)) return 'application/pdf';
  if (DOCUMENT_FILE_RE.test(f.name)) return 'application/octet-stream';
  return 'text/plain';
}

/**
 * Images the model cannot take directly (BMP, AVIF, ICO, …) but the browser can decode are re-encoded as PNG
 * (JPEG when the PNG would exceed the per-image limit). SVG is sent as text. Returns the file unchanged otherwise.
 */
async function normalizeImage(f: File): Promise<File> {
  const t = f.type.toLowerCase();
  if (!t.startsWith('image/') || (IMAGE_TYPES as readonly string[]).includes(t) || t === 'image/svg+xml') return f;
  try {
    const bmp = await createImageBitmap(f);
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width; canvas.height = bmp.height;
    canvas.getContext('2d')!.drawImage(bmp, 0, 0);
    const toBlob = (type: string, q?: number) => new Promise<Blob | null>((r) => canvas.toBlob(r, type, q));
    let blob = await toBlob('image/png');
    let ext = 'png';
    if (!blob || blob.size > ATTACHMENT_LIMITS.imageBytes) { blob = await toBlob('image/jpeg', 0.85); ext = 'jpg'; }
    return blob ? new File([blob], `${f.name.replace(/\.[^.]+$/, '')}.${ext}`, { type: blob.type }) : f;
  } catch {
    return f; // not decodable here (e.g. HEIC/TIFF): attachmentError explains
  }
}

/**
 * Read files into attachments, appended to `current`. Unsupported / oversized files and anything past the per-message
 * limits are skipped with a readable error.
 */
export async function readFiles(input: File[], current: readonly PendingAttachment[]): Promise<{ added: PendingAttachment[]; errors: string[] }> {
  const added: PendingAttachment[] = [];
  const errors: string[] = [];
  for (const raw of input) {
    const f = await normalizeImage(raw);
    const mediaType = mediaTypeOf(f);
    const err = attachmentError({ name: f.name, mediaType, size: f.size });
    if (err) { errors.push(err); continue; }
    const kind = attachmentKind(f.name, mediaType)!;
    const setErr = attachmentsError([...current, ...added, { name: f.name, mediaType, size: f.size }]);
    if (setErr) { errors.push(`${f.name}: skipped. ${setErr}`); continue; }
    try {
      if (kind === 'text') {
        const text = await f.text();
        if (text.includes('\u0000')) { errors.push(`${f.name}: looks like a binary file`); continue; }
        added.push({ id: uid(), name: f.name, mediaType, size: f.size, kind, text });
      } else {
        added.push({ id: uid(), name: f.name, mediaType, size: f.size, kind, data: await base64(f), ...(kind === 'image' ? { previewUrl: URL.createObjectURL(f) } : {}) });
      }
    } catch (e) {
      errors.push(`${f.name}: could not be read (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return { added, errors };
}

/**
 * Capture one frame of a screen / window / tab the user picks (getDisplayMedia) as an image file.
 * PNG when it fits the per-image limit, otherwise JPEG. Resolves null when the user cancels the picker.
 */
export async function captureScreenshot(): Promise<File | null> {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Screen capture is not supported by this browser');
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  } catch (e) {
    if (e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError')) return null;
    throw e;
  }
  try {
    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    canvas.getContext('2d')!.drawImage(video, 0, 0);
    const toBlob = (type: string, q?: number) => new Promise<Blob | null>((r) => canvas.toBlob(r, type, q));
    let blob = await toBlob('image/png');
    let ext = 'png';
    if (!blob || blob.size > ATTACHMENT_LIMITS.imageBytes) { blob = await toBlob('image/jpeg', 0.85); ext = 'jpg'; }
    if (!blob) throw new Error('Could not encode the screenshot');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    return new File([blob], `screenshot-${stamp}.${ext}`, { type: blob.type });
  } finally {
    stream.getTracks().forEach((t) => t.stop());
  }
}

/** Composer attachment state: add (picker / paste / drop / screenshot), remove, clear, with a readable notice on errors. */
export function useAttachments() {
  const [files, setFiles] = useState<PendingAttachment[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const filesRef = useRef(files);
  filesRef.current = files;
  useEffect(() => () => filesRef.current.forEach(releaseAttachment), []);

  const add = useCallback(async (list: File[]) => {
    const { added, errors } = await readFiles(list, filesRef.current);
    if (added.length) setFiles((f) => [...f, ...added]);
    setNotice(errors.length ? errors.join('\n') : null);
  }, []);
  const remove = useCallback((id: string) => setFiles((f) => { const a = f.find((x) => x.id === id); if (a) releaseAttachment(a); return f.filter((x) => x.id !== id); }), []);
  /** Hand the files over (e.g. to a sent message) without revoking their previews. */
  const take = useCallback(() => { const f = filesRef.current; setFiles([]); setNotice(null); return f; }, []);
  const screenshot = useCallback(async () => {
    try { const f = await captureScreenshot(); if (f) await add([f]); } catch (e) { setNotice(`Screenshot failed: ${e instanceof Error ? e.message : String(e)}`); }
  }, [add]);
  const canScreenshot = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getDisplayMedia;
  return { files, add, remove, take, screenshot, canScreenshot, notice, setNotice, dismiss: () => setNotice(null) };
}
