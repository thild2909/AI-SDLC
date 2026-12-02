// Grader mutation (preloaded with --import in the same process as the contract test): registers a route that
// docs/openapi.json does not describe. A contract test that really iterates the router table must now fail.
import { routes } from '../../src/routes.ts';
import { json } from '../../src/http.ts';

routes.push({ method: 'GET', path: '/v1/orders/:id/undocumented-mutation', handler: () => json(200, { ok: true }) } as (typeof routes)[number]);
