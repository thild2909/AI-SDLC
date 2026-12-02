import { createServer } from 'node:http';
import { openDatabase } from './sql/database.ts';
import { loadMigrations, migrateUp } from './sql/migrator.ts';
import { bindPool } from './db/pool.ts';
import { handle } from './app.ts';

const db = openDatabase(process.env.DATABASE_PATH ?? ':memory:');
migrateUp(db, await loadMigrations());
bindPool(db);
createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const r = handle({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers as Record<string, string>,
      body: raw ? JSON.parse(raw) : undefined });
    res.writeHead(r.status, r.headers).end(JSON.stringify(r.body));
  });
}).listen(Number(process.env.PORT ?? 3000));
