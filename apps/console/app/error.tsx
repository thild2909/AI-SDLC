'use client';
import { RotateCcw } from 'lucide-react';
import { ErrorPanel } from '@/components/ui';
import { describeError } from '@/lib/errors';

export default function RouteError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="mx-auto max-w-2xl space-y-4 py-10">
      <h1 className="text-title-lg font-semibold">Something went wrong</h1>
      <ErrorPanel error={describeError(error)} context={error.digest ? `digest ${error.digest}` : undefined} />
      <button type="button" className="btn-secondary" onClick={reset}><RotateCcw className="size-4" aria-hidden />Try again</button>
    </div>
  );
}
