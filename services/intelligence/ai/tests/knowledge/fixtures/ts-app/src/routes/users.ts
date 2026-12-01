// @ts-nocheck
import express from 'express';
import { TokenService } from '../auth/jwt.js';

const router = express.Router();
const tokens = new TokenService();

router.get('/users/:id', getUser);
router.post('/users', (req, res) => res.status(201).end());

function getUser(req, res) {
  tokens.verify(req.headers.authorization);
  res.json({ id: req.params.id });
}

export default router;
