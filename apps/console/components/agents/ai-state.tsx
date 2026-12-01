import { ErrorPanel, Notice } from '@/components/ui';
import { describeError } from '@/lib/errors';
import { AiHttpError, AiNotConnectedError, type AiConnection } from '@/lib/server/ai';

/** Connection state of the AI service admin API (agents / skills pages). */
export function AiConnectionNotice({ conn }: { conn: AiConnection }) {
  if (conn.state === 'connected') return null;
  if (conn.state === 'not_configured') return <Notice tone="warn"><strong>AI service not connected.</strong> {conn.reason}. Set <code className="mono">MSN_AI_URL</code> on the console server to the AI service HTTP API (local stack: <code className="mono">http://localhost:8090</code>) to manage skills. Until then, only built-in defaults are shown.</Notice>;
  return <Notice tone="bad"><strong>AI service unreachable.</strong> {conn.url}: {conn.reason}.</Notice>;
}

export function AiError({ error, context }: { error: unknown; context: string }) {
  if (error instanceof AiNotConnectedError) return <AiConnectionNotice conn={error.connection} />;
  if (error instanceof AiHttpError && error.status === 403) return <Notice tone="warn"><strong>Not allowed.</strong> {error.detail}</Notice>;
  return <ErrorPanel error={describeError(error)} context={context} />;
}
