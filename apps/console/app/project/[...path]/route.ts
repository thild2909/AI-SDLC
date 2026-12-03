import type { NextRequest } from 'next/server';
import { PREVIEW_PATH_HEADER, forwardToPreview, isPreviewPath } from '../../../lib/preview-route';

/** `/project/<slug>/…`: live previews (lib/preview-route.ts). The middleware sets the exact path (trailing slash, rewrites). */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function handle(req: NextRequest): Promise<Response> {
  const hinted = req.headers.get(PREVIEW_PATH_HEADER);
  const path = hinted && isPreviewPath(hinted) ? hinted : `${req.nextUrl.pathname}${req.nextUrl.search}`;
  return forwardToPreview(req, path, process.env.MSN_PREVIEW_PROXY_URL?.trim() || undefined);
}
export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const HEAD = handle;
export const OPTIONS = handle;
