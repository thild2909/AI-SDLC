// Runs every workspace's node:test suite in one process tree (replacement for `pnpm -r test`).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const globs = ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'];
const r = spawnSync(process.execPath, ['--test', ...globs], { stdio: 'inherit', cwd: root });
process.exit(r.status ?? 1);
