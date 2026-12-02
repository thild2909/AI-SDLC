import { handle } from '../src/app.ts';
import type { Ctx } from '../src/ctx.ts';

export const call = (ctx: Ctx, merchant: string, method: string, url: string, body?: unknown) =>
  handle(ctx, { method, url, headers: { 'x-merchant-id': merchant }, body });
