/** tRPC / network error → display model. Pure (works for TRPCClientError and plain errors). */
export interface ErrorView { title: string; code: string; message: string; msnCode: string | null; retryable: boolean; status: number | null }

const TITLES: Record<string, string> = {
  UNAUTHORIZED: 'Not signed in', FORBIDDEN: 'Not allowed', NOT_FOUND: 'Not found', CONFLICT: 'Conflict', BAD_REQUEST: 'Invalid request',
  UNPROCESSABLE_CONTENT: 'Rejected', PRECONDITION_FAILED: 'Precondition failed', TOO_MANY_REQUESTS: 'Rate limited',
  SERVICE_UNAVAILABLE: 'Platform unavailable', TIMEOUT: 'Timed out', INTERNAL_SERVER_ERROR: 'Platform error', NETWORK: 'Platform unreachable',
  CLIENT_ERROR: 'Console error',
};
const RETRYABLE = new Set(['SERVICE_UNAVAILABLE', 'TIMEOUT', 'TOO_MANY_REQUESTS', 'NETWORK', 'INTERNAL_SERVER_ERROR']);

export function describeError(e: unknown): ErrorView {
  const err = e as { message?: unknown; data?: { code?: unknown; httpStatus?: unknown; msnCode?: unknown } | null; cause?: unknown } | null;
  const message = typeof err?.message === 'string' && err.message ? err.message : String(e);
  let code = typeof err?.data?.code === 'string' ? err.data.code : '';
  if (!code) {
    if (/fetch failed|ECONNREFUSED|NetworkError|Failed to fetch|aborted|ENOTFOUND/i.test(message)) code = 'NETWORK';
    // A bug in the console itself (e.g. "Cannot destructure property … of undefined") must not be blamed on the platform.
    else if (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError || e instanceof SyntaxError) code = 'CLIENT_ERROR';
    else code = 'INTERNAL_SERVER_ERROR';
  }
  const status = typeof err?.data?.httpStatus === 'number' ? err.data.httpStatus : null;
  const msnCode = typeof err?.data?.msnCode === 'string' ? err.data.msnCode : null;
  return { title: TITLES[code] ?? 'Error', code, message: code === 'NETWORK' ? 'The platform API could not be reached. Check MSN_PLATFORM_URL and that the platform is running.' : code === 'CLIENT_ERROR' ? `${message}. Reload the page; if it happens again, report it.` : message, msnCode, retryable: RETRYABLE.has(code), status };
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: ErrorView };
export async function settle<T>(p: Promise<T>): Promise<Result<T>> {
  try { return { ok: true, data: await p }; } catch (e) { return { ok: false, error: describeError(e) }; }
}
