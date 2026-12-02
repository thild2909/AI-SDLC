/**
 * POST /api/backlog/extract — text of a PDF / Word requirement attachment, extracted on the console server (unpdf /
 * mammoth, lib/server/document-extract.ts). The platform stores these types without text (it has no parser); the
 * create form / attachments panel sends this text along as `extractedText`. Same-origin only; requires a session.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { isSameOrigin } from '@/lib/auth';
import { ATTACHMENT_MAX_BYTES, needsConsoleExtraction } from '@/lib/backlog';
import { extractDocument } from '@/lib/server/document-extract';
import { getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Body = z.object({
  filename: z.string().min(1).max(255),
  contentBase64: z.string().min(1).max(Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4 + 4).regex(/^[A-Za-z0-9+/]*={0,2}$/, 'base64'),
});

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  if (!(await getVerifiedSession())) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues.map((i) => i.message).join('; ') }, { status: 400 });
  if (!needsConsoleExtraction(parsed.data.filename)) return NextResponse.json({ error: 'only PDF and Word (.docx) files are extracted here' }, { status: 400 });
  try {
    const r = await extractDocument(parsed.data.filename, parsed.data.contentBase64);
    return NextResponse.json({ text: r.text, truncated: r.truncated });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'extraction failed' }, { status: 422 });
  }
}
