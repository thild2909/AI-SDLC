import type { Request, Response } from './http.ts';

export interface RouteContext {
  req: Request;
  url: URL;
  tenant: string;
  params: string[];
}

export interface Route {
  method: string;
  pattern: RegExp;
  handler: (c: RouteContext) => Response;
}
