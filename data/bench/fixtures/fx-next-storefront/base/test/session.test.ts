import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb } from '../lib/db/client.ts';
import { createSession, getSessionUser } from '../lib/auth/session.ts';
import { call, cookieFrom } from './helpers.ts';

beforeEach(() => resetDb(':memory:'));

test('a session cookie identifies the user', () => {
  const sid = createSession('u_alice');
  const req = new Request('http://x/', { headers: { cookie: `sid=${sid}` } });
  assert.equal(getSessionUser(req)?.email, 'alice@example.com');
  assert.equal(getSessionUser(new Request('http://x/')), null);
});

test('POST /api/session signs in a seeded user', async () => {
  const res = await call('/api/session', { method: 'POST', json: { email: 'bob@example.com' } });
  assert.equal(res.status, 201);
  const html = await (await call('/', { cookie: cookieFrom(res) })).text();
  assert.match(html, /Hi, Bob/);
  assert.equal((await call('/api/session', { method: 'POST', json: { email: 'x@y.z' } })).status, 401);
});
