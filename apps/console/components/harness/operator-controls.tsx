'use client';
/**
 * Pause / resume / cancel / steer / resume-from-checkpoint (lead|admin). Every action goes through an in-page confirm
 * dialog; the platform records it as an intervention + `harness.operator_action` event before calling the harness.
 */
import { Pause, Play, Send, Square, History } from 'lucide-react';
import { useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { ACTION_COPY, actionStates, type HarnessOperator, type OperatorAction } from '@/lib/harness';
import { trpc } from '@/lib/trpc/react';
import { HarnessConfirmDialog, type ConfirmValues } from './confirm-dialog';

export function OperatorControls({ sessionId, op, canOperate, onDone, resumeCheckpointId, onResumeTargetHandled }: {
  sessionId: string; op: HarnessOperator; canOperate: boolean; onDone: () => void;
  /** set by the checkpoints list: open the resume-request dialog for that checkpoint */
  resumeCheckpointId?: string | null; onResumeTargetHandled?: () => void;
}) {
  const [open, setOpen] = useState<OperatorAction | null>(null);
  const [message, setMessage] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const states = actionStates(op, canOperate);
  const ok = (msg: string) => { setDone(msg); setOpen(null); setMessage(''); onResumeTargetHandled?.(); onDone(); };
  const pause = trpc.harness.actions.pause.useMutation({ onSuccess: (r) => ok(`Paused at checkpoint ${r.checkpointId || '(pending)'} · intervention ${r.interventionId}`) });
  const resume = trpc.harness.actions.resume.useMutation({ onSuccess: (r) => ok(`Resumed under fencing token ${r.fencingToken} · intervention ${r.interventionId}`) });
  const cancel = trpc.harness.actions.cancel.useMutation({ onSuccess: (r) => ok(`Cancelled · intervention ${r.interventionId}`) });
  const steer = trpc.harness.actions.steer.useMutation({ onSuccess: (r) => ok(`Steering delivered at the next turn · intervention ${r.interventionId}`) });
  const request = trpc.harness.actions.resumeFromCheckpoint.useMutation({ onSuccess: (r) => ok(`Resume request ${r.requestId} recorded (${r.status}) — honoured on the next resume`) });
  const active = open === 'pause' ? pause : open === 'resume' ? resume : open === 'cancel' ? cancel : open === 'steer' ? steer : request;
  const target = resumeCheckpointId ?? op.latestCheckpointId;
  const dialogOpen = open !== null || !!resumeCheckpointId;
  const kind: OperatorAction = resumeCheckpointId ? 'resume_request' : (open ?? 'pause');

  function confirm(v: ConfirmValues) {
    setDone(null);
    switch (kind) {
      case 'pause': pause.mutate({ sessionId, ...v }); break;
      case 'resume': resume.mutate({ sessionId, ...v }); break;
      case 'cancel': cancel.mutate({ sessionId, ...v }); break;
      case 'steer': steer.mutate({ sessionId, message: message.trim() || v.reason, reasonCode: v.reasonCode }); break;
      case 'resume_request': if (target) request.mutate({ sessionId, checkpointId: target, ...v }); break;
    }
  }
  const btn = (a: OperatorAction, label: string, Icon: typeof Pause, cls = 'btn-secondary') => {
    const s = states[a];
    return (
      <button type="button" className={cls} disabled={!s.enabled} onClick={() => { setDone(null); setOpen(a); }} title={s.reason ?? ACTION_COPY[a].title} aria-describedby={s.reason ? `why-${a}` : undefined}>
        <Icon className="size-4" aria-hidden />{label}
      </button>
    );
  };
  const copy = ACTION_COPY[kind];
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Operator actions">
        {btn('pause', 'Pause', Pause)}
        {btn('resume', 'Resume', Play)}
        {btn('resume_request', 'Request resume', History)}
        {btn('steer', 'Steer', Send)}
        {btn('cancel', 'Cancel', Square, 'btn-danger')}
      </div>
      <ul className="muted space-y-0.5 text-xs">
        {(Object.keys(states) as OperatorAction[]).filter((a) => states[a].reason).map((a) => <li key={a} id={`why-${a}`}>{ACTION_COPY[a].title}: {states[a].reason}</li>)}
      </ul>
      <HarnessConfirmDialog open={dialogOpen} title={kind === 'resume_request' && target ? `${copy.title} ${target}` : copy.title} description={copy.confirm} danger={copy.danger}
        confirmLabel={copy.title} pending={active.isPending} minReason={kind === 'steer' ? 0 : 3} defaultReasonCode={kind === 'steer' ? 'AGENT_WRONG_APPROACH' : 'OTHER'}
        reasonLabel={kind === 'steer' ? 'Note for the audit trail (optional)' : undefined}
        onConfirm={confirm} onClose={() => { setOpen(null); onResumeTargetHandled?.(); }}>
        {kind === 'steer' ? (
          <label className="flex flex-col gap-1">Instruction to the agent
            <textarea rows={4} maxLength={10_000} required value={message} onChange={(e) => setMessage(e.target.value)} />
          </label>
        ) : null}
        <MutationStatus error={active.error} pending={false} />
      </HarnessConfirmDialog>
      <MutationStatus error={null} success={done} />
    </div>
  );
}
