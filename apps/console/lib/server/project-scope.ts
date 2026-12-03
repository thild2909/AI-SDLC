/** Server side of the shared Engineering project scope (lib/project-scope.ts). */
import { cookies } from 'next/headers';
import { ENG_PROJECT_COOKIE } from '../project-scope';
import { first, type SearchParams } from '../params';

/**
 * The project an Engineering page shows: `?projectId=` when the URL names one (a shared link; `?projectId=` empty
 * means all projects), otherwise the project picked in the header. undefined = all projects.
 */
export async function scopedProjectId(sp: SearchParams, key = 'projectId'): Promise<string | undefined> {
  if (sp[key] !== undefined) return first(sp[key]);
  const raw = (await cookies()).get(ENG_PROJECT_COOKIE)?.value;
  return raw ? decodeURIComponent(raw) : undefined;
}
