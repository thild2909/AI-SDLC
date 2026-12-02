import { Loader2 } from 'lucide-react';

/**
 * Instant navigation feedback. Pages here are `force-dynamic` and wait on several backend calls; without this
 * boundary Next keeps the previous page on screen until they resolve, so links (e.g. "New task") look dead.
 */
export default function Loading() {
  return (
    <div className="flex min-h-[50vh] items-center justify-center" role="status" aria-live="polite">
      <Loader2 className="size-5 animate-spin text-zinc-400" aria-hidden />
      <span className="sr-only">Loading…</span>
    </div>
  );
}
