// node:http adapter around the pure handler. `node apps/api/src/main.ts` (PORT, DB_FILE, SECRETS_KEY_HEX).
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { openDb } from '../../../packages/db/src/index.ts';
import { handle } from './app.ts';
import { createCtx } from './ctx.ts';

const keyHex = process.env.SECRETS_KEY_HEX ?? '';
if (keyHex.length !== 64) throw new Error('SECRETS_KEY_HEX (32 bytes hex) is required');
const ctx = createCtx({
  db: openDb(process.env.DB_FILE ?? 'payments.db'),
  now: () => Date.now(),
  id: (prefix) => `${prefix}_${randomUUID()}`,
  resolveHost: async (host) => (await lookup(host, { all: true })).map((a) => a.address),
  secretsKey: Buffer.from(keyHex, 'hex'),
});

createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', async () => {
    try {
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
      const out = await handle(ctx, { method: req.method ?? 'GET', url: req.url ?? '/', headers, body: raw ? JSON.parse(raw) : undefined });
      res.writeHead(out.status, out.headers).end(JSON.stringify(out.body));
    } catch {
      res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"code":"INTERNAL","message":"internal error"}}');
    }
  });
}).listen(Number(process.env.PORT ?? 8080));
