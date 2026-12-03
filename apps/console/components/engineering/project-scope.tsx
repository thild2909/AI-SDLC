'use client';
/**
 * Header project picker shared by every Engineering page (lib/project-scope.ts): the choice is kept in a cookie, so
 * moving between steps and tool pages keeps the same project. A `?projectId=` in the URL (a shared link) is adopted.
 */
import { FolderClosed } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ENG_PROJECT_COOKIE } from '@/lib/project-scope';
import { trpc } from '@/lib/trpc/react';

const readCookie = (): string => {
  const hit = document.cookie.split('; ').find((c) => c.startsWith(`${ENG_PROJECT_COOKIE}=`));
  return hit ? decodeURIComponent(hit.slice(ENG_PROJECT_COOKIE.length + 1)) : '';
};
const writeCookie = (projectId: string) => {
  document.cookie = `${ENG_PROJECT_COOKIE}=${encodeURIComponent(projectId)}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`;
};

export function EngineeringProjectPicker({ className = '' }: { className?: string }) {
  const router = useRouter();
  const path = usePathname();
  const params = useSearchParams();
  const fromUrl = params.get('projectId');
  const [value, setValue] = useState<string | null>(null);
  const projects = trpc.projects.list.useQuery(undefined, { staleTime: 60_000, retry: false });

  // A link that names a project (or "all", empty) becomes the shared choice.
  useEffect(() => {
    if (fromUrl !== null) { writeCookie(fromUrl); setValue(fromUrl); } else setValue(readCookie());
  }, [fromUrl]);

  const pick = (projectId: string) => {
    writeCookie(projectId);
    setValue(projectId);
    // Drop the URL's own project (the cookie now decides) and any page cursor of the previous project.
    const next = new URLSearchParams(params.toString());
    next.delete('projectId'); next.delete('cursor');
    const qs = next.toString();
    const url = `${path}${qs ? `?${qs}` : ''}`;
    if (url === `${path}${params.toString() ? `?${params.toString()}` : ''}`) router.refresh(); else router.replace(url);
  };

  const items = projects.data?.items ?? [];
  return (
    <label className={`relative flex min-w-0 items-center ${className}`}>
      <span className="sr-only">Project shown on Engineering pages</span>
      <FolderClosed className="pointer-events-none absolute left-2.5 size-3.5 text-zinc-500" aria-hidden />
      <select value={value ?? ''} onChange={(e) => pick(e.target.value)} disabled={value === null || projects.isLoading}
        className="!h-8 w-full max-w-56 truncate !pl-8 !text-label" title="Project shown on every Engineering page">
        <option value="">All projects</option>
        {/* the saved project may not be in the list yet (loading) or any more (deleted): keep it selectable */}
        {value && !items.some((p) => p.projectId === value) ? <option value={value}>{projects.isLoading ? 'Loading…' : value}</option> : null}
        {items.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
      </select>
    </label>
  );
}
