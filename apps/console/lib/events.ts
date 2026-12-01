/**
 * Task event (docs/08 §11 envelope) → display line. Pure; used by the client-side live stream component.
 * Event payloads are untrusted data: they are only ever rendered as text, never as HTML.
 */
export interface EventLike { eventId?: string; eventType?: string; actor?: string; occurredAt?: string; payload?: unknown; seq?: number }
export interface EventLine { id: string; time: string; type: string; actor: string; summary: string; tone: 'ok' | 'bad' | 'warn' | 'info' }

const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined);
const MAX = 240;
const clip = (s: string) => (s.length > MAX ? `${s.slice(0, MAX - 1)}…` : s);

export function summarizeEvent(type: string, payload: unknown): { summary: string; tone: EventLine['tone'] } {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const g = (k: string) => str(p[k]);
  switch (type) {
    case 'task.state_changed': case 'work_item.state_changed': {
      const to = g('to') ?? '?';
      return { summary: `${g('from') ?? '∅'} → ${to}${g('reason') ? ` (${g('reason')})` : ''}`, tone: to === 'failed' || to === 'escalated' ? 'bad' : to === 'completed' ? 'ok' : 'info' };
    }
    case 'tool.invoked': return { summary: `${g('capability') ?? 'tool'} via ${g('backend') ?? '?'}`, tone: 'info' };
    case 'tool.completed': return { summary: `${g('capability') ?? 'tool'} ok`, tone: 'ok' };
    case 'tool.failed': return { summary: `${g('capability') ?? 'tool'} failed: ${g('error_code') ?? g('errorCode') ?? 'error'}`, tone: 'bad' };
    case 'policy.decided': {
      const v = g('verdict') ?? '?';
      return { summary: `${v} by ${g('decided_by') ?? g('decidedBy') ?? '?'}${g('reason') ? ` — ${g('reason')}` : ''}`, tone: v === 'deny' ? 'bad' : v === 'ask' ? 'warn' : 'info' };
    }
    case 'verification.gate_evaluated': {
      const s = g('status') ?? '?';
      return { summary: `${g('gate') ?? 'gate'} ${s}${g('proof_level') ?? g('proofLevel') ? ` @ ${g('proof_level') ?? g('proofLevel')}` : ''}`, tone: s === 'passed' ? 'ok' : s === 'failed' ? 'bad' : 'warn' };
    }
    case 'completion.claimed': return { summary: 'agent claimed completion (pending guard + gates)', tone: 'warn' };
    case 'completion.rejected': {
      const r = Array.isArray(p.reasons) ? p.reasons.map((x) => str(x) ?? '').filter(Boolean).join('; ') : g('reason');
      return { summary: `claim rejected${r ? `: ${r}` : ''}`, tone: 'bad' };
    }
    case 'failure.attributed': return { summary: `${g('class') ?? '?'} (confidence ${g('confidence') ?? '?'})`, tone: 'bad' };
    case 'checkpoint.created': return { summary: `${g('kind') ?? 'checkpoint'} checkpoint`, tone: 'info' };
    case 'approval.requested': return { summary: `approval requested: ${g('action') ?? '?'} (${g('side_effect_class') ?? g('sideEffectClass') ?? '?'})`, tone: 'warn' };
    case 'approval.decided': return { summary: `approval ${g('decision') ?? 'decided'}`, tone: g('decision') === 'approved' ? 'ok' : 'bad' };
    case 'budget.threshold_reached': return { summary: `budget ${g('scope') ?? ''} at ${g('pct') ?? '?'}%`, tone: 'warn' };
    case 'intervention.recorded': return { summary: `${g('type') ?? 'intervention'} (${g('reason_code') ?? g('reasonCode') ?? '?'})`, tone: 'warn' };
    default: {
      const keys = Object.keys(p).slice(0, 4).map((k) => `${k}=${str(p[k]) ?? '…'}`);
      return { summary: keys.join(' '), tone: 'info' };
    }
  }
}

export function formatEvent(e: EventLike, fallbackId: string): EventLine {
  const type = e.eventType ?? 'unknown';
  const { summary, tone } = summarizeEvent(type, e.payload);
  const t = e.occurredAt ? new Date(e.occurredAt) : null;
  return {
    id: e.eventId ?? fallbackId,
    time: t && !Number.isNaN(t.getTime()) ? t.toISOString().slice(11, 19) : '--:--:--',
    type, actor: e.actor ?? 'system', summary: clip(summary), tone,
  };
}

/** Parse one SSE `data` field. Returns null for non-JSON or non-object data (shown as a parse warning). */
export function parseEventData(data: string): EventLike | null {
  try {
    const v: unknown = JSON.parse(data);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as EventLike) : null;
  } catch { return null; }
}

/** Append with de-duplication by id and a bounded buffer (newest last). */
export function appendEvents(buf: readonly EventLine[], add: readonly EventLine[], max = 500): EventLine[] {
  const seen = new Set(buf.map((e) => e.id));
  const out = [...buf];
  for (const e of add) if (!seen.has(e.id)) { seen.add(e.id); out.push(e); }
  return out.length > max ? out.slice(out.length - max) : out;
}
