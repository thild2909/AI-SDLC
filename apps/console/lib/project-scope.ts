/**
 * Engineering project scope (server- and client-safe): one project choice shared by every Engineering page.
 * The header picker (components/engineering/project-scope.tsx) writes it to a cookie; pages read it through
 * lib/server/project-scope.ts. A `?projectId=` in the URL (a shared link) still wins and is copied into the cookie.
 */
export const ENG_PROJECT_COOKIE = 'msn_eng_project';

/** Routes whose content follows the shared project scope: the header picker shows there. */
const SCOPED_ROUTES = ['/engineering', '/backlog', '/deployments', '/monitoring'] as const;

export const isProjectScopedRoute = (path: string): boolean =>
  SCOPED_ROUTES.some((r) => path === r || path.startsWith(`${r}/`));
