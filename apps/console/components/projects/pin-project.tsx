'use client';
/** Pin / unpin a project to the sidebar's "Pinned" section (Claude-style; kept per tenant + user in this browser). */
import { Pin, PinOff } from 'lucide-react';
import { usePinnedProjects } from '@/components/workspace/store';

export function PinProjectButton({ owner, projectId }: { owner: string; projectId: string }) {
  const { pins, setPinned } = usePinnedProjects(owner);
  const pinned = pins.includes(projectId);
  return (
    <button type="button" className="btn-ghost !h-7 !text-label" aria-pressed={pinned} onClick={() => setPinned(projectId, !pinned)}
      title={pinned ? 'Remove from the sidebar' : 'Show this project in the sidebar'}>
      {pinned ? <PinOff className="size-3.5" aria-hidden /> : <Pin className="size-3.5" aria-hidden />}{pinned ? 'Unpin' : 'Pin'}
    </button>
  );
}
