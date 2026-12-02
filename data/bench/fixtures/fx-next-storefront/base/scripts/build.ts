/**
 * "next build" for this fixture: imports every route handler and server-renders every page
 * (dynamic pages through generateStaticParams). Exits 1 if anything fails to load or render.
 */
import { resetDb } from '../lib/db/client.ts';
import { discoverRoutes, handle } from '../lib/router.ts';
import { pathToFileURL } from 'node:url';

resetDb(':memory:');
let failed = 0;
const fail = (what: string, why: string) => {
  failed++;
  console.error(`x ${what}: ${why}`);
};

for (const r of discoverRoutes()) {
  let mod: Record<string, unknown>;
  try {
    mod = await import(pathToFileURL(r.file).href);
  } catch (err) {
    fail(r.pattern, `cannot import ${r.kind}: ${(err as Error).message}`);
    continue;
  }
  if (r.kind === 'route') {
    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].filter((m) => typeof mod[m] === 'function');
    if (methods.length === 0) fail(r.pattern, 'route.ts exports no HTTP method handler');
    else console.log(`λ ${r.pattern} (${methods.join(', ')})`);
    continue;
  }
  if (typeof mod.default !== 'function') {
    fail(r.pattern, 'page.ts has no default export');
    continue;
  }
  let paths: string[] = [r.pattern];
  if (r.dynamic) {
    if (typeof mod.generateStaticParams !== 'function') {
      console.log(`ƒ ${r.pattern} (dynamic, rendered on demand)`);
      continue;
    }
    const params = (await (mod.generateStaticParams as () => unknown)()) as Record<string, string>[];
    paths = params.map((p) => r.pattern.replace(/\[(\w+)\]/g, (_, k: string) => encodeURIComponent(p[k])));
  }
  for (const path of paths) {
    const res = await handle(new Request(`http://build.local${path}`));
    const html = await res.text();
    if (res.status !== 200) fail(path, `status ${res.status}\n${html.slice(0, 500)}`);
    else if (!html.includes('</html>')) fail(path, 'did not render a full document');
    else console.log(`○ ${path}`);
  }
}

if (failed) {
  console.error(`build failed: ${failed} error(s)`);
  process.exit(1);
}
console.log('build ok');
