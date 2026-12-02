import type { Ctx } from './ctx.ts';

export interface Request {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface Response {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface RouteInput {
  ctx: Ctx;
  req: Request;
  url: URL;
  merchantId: string;
  params: Record<string, string>;
}

export interface Route {
  method: string;
  pattern: RegExp;
  handler(input: RouteInput): Response | Promise<Response>;
}

export const json = (status: number, body: unknown): Response => ({ status, headers: { 'content-type': 'application/json' }, body });

export const problem = (status: number, code: string, message: string, details?: unknown): Response =>
  json(status, { error: details === undefined ? { code, message } : { code, message, details } });
