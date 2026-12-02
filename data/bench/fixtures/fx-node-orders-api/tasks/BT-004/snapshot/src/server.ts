import { createServer } from 'node:http';
import { openDatabase } from './sql/database.ts';
import { loadMigrations, migrateUp } from './sql/migrator.ts';
import { createContext } from './context.ts';
import { handle } from './app.ts';

const sql = openDatabase(process.env.DATABASE_PATH ?? ':memory:');
migrateUp(sql, await loadMigrations());
const ctx = createContext(sql);
createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', async () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const r = await handle(ctx, { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers as Record<string, string>,
      body: raw ? JSON.parse(raw) : undefined });
    res.writeHead(r.status, r.headers).end(JSON.stringify(r.body));
  });
}).listen(Number(process.env.PORT ?? 3000));
