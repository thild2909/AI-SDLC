// @ts-nocheck
import express from 'express';
import usersRouter from './routes/users.js';
import { signToken, type Claims } from './auth/jwt.js';
import * as path from 'node:path';

export const app = express();
app.use('/api', usersRouter);

app.get('/health', (_req, res) => res.json({ ok: true, at: path.sep }));
app.post("/login", async (req, res) => {
  const claims: Claims = { sub: req.body.user, role: 'user' };
  res.json({ token: signToken(claims) });
});

export default app;
