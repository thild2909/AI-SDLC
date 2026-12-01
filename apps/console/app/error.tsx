'use client';
import { ErrorPanel } from '@/components/ui';
import { describeError } from '@/lib/errors';

export default function RouteError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="space-y-3">
      <ErrorPanel error={describeError(error)} context={error.digest ? `digest ${error.digest}` : undefined} />
      <button type="button" className="btn-secondary" onClick={reset}>Try again</button>
    </div>
  );
}
