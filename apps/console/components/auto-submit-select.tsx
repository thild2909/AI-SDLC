'use client';
/**
 * A select that updates one URL search param as soon as it changes (other params kept, `cursor` dropped).
 * Inside a GET form it still works without JavaScript via the form's submit button.
 */
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useTransition, type ReactNode } from 'react';

export function AutoSubmitSelect({ name, value, label, children, className = '' }: { name: string; value: string; label: ReactNode; children: ReactNode; className?: string }) {
  const router = useRouter();
  const path = usePathname();
  const sp = useSearchParams();
  const [pending, start] = useTransition();
  return (
    <label className="flex items-center gap-2 text-sm" aria-busy={pending}>
      <span className="muted">{label}</span>
      <select name={name} defaultValue={value} className={className} onChange={(e) => {
        const next = new URLSearchParams(sp.toString());
        next.delete('cursor');
        if (e.target.value) next.set(name, e.target.value); else next.delete(name);
        start(() => router.push(`${path}${next.size ? `?${next}` : ''}`));
      }}>{children}</select>
    </label>
  );
}
