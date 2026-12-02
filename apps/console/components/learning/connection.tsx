/** AI service connection banner shared by the Learning pages (same wording as /memory). */
import { Notice } from '@/components/ui';
import type { AiConnection } from '@/lib/server/ai';

export function AiConnectionNotice({ conn, what }: { conn: Exclude<AiConnection, { state: 'connected' }>; what: string }) {
  if (conn.state === 'not_configured') {
    return <Notice tone="warn"><strong>AI service not connected.</strong> {conn.reason}. {what} live in the AI service (<code className="mono">MSN_AI_URL</code>; local stack: <code className="mono">http://localhost:8090</code>).</Notice>;
  }
  return <Notice tone="bad"><strong>AI service unreachable.</strong> {conn.url}: {conn.reason}</Notice>;
}
