/** Shared guard + error mapping for console route handlers that proxy mutations to the AI service admin API. */
import { NextResponse, type NextRequest } from 'next/server';
import { isSameOrigin } from '../auth';
import { AiHttpError, AiNotConnectedError } from './ai';
import { getVerifiedSession } from './session';

/** Same-origin + signed-in check; returns an error response or null. Authorization itself is the AI service's job. */
export async function guardMutation(req: NextRequest): Promise<NextResponse | null> {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) {
    return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  }
  if (!(await getVerifiedSession())) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  return null;
}

export function aiErrorResponse(e: unknown): NextResponse {
  if (e instanceof AiNotConnectedError) return NextResponse.json({ error: `AI service ${e.connection.state.replace('_', ' ')}: ${e.connection.reason}` }, { status: 503 });
  if (e instanceof AiHttpError) return NextResponse.json({ error: e.detail || `AI service answered HTTP ${e.status}` }, { status: e.status });
  return NextResponse.json({ error: 'AI service request failed' }, { status: 502 });
}
