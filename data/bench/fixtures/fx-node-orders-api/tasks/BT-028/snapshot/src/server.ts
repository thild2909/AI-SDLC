import { createServer } from 'node:http';
import { createDb, seedOrders } from './db.ts';
import { createState, handle } from './app.ts';

const state = createState(createDb(seedOrders(50)));
createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const r = handle(state, { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers as Record<string, string>,
      body: raw ? JSON.parse(raw) : undefined });
    res.writeHead(r.status, r.headers).end(JSON.stringify(r.body));
  });
}).listen(Number(process.env.PORT ?? 3000));
