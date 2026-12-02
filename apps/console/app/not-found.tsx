import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center text-center">
      <p className="muted text-sm font-medium">404</p>
      <h1 className="mt-2 text-display-sm font-semibold tracking-tight">This page does not exist</h1>
      <p className="muted mt-2 max-w-md text-sm">The link may be wrong, or the item was removed or belongs to another tenant.</p>
      <Link href="/" className="btn mt-6"><ArrowLeft className="size-4" aria-hidden />Back to the overview</Link>
    </div>
  );
}
