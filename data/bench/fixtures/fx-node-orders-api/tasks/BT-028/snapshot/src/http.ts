export interface Request {
  method: string;
  url: string;
  /** header names are matched case-insensitively */
  headers?: Record<string, string>;
  body?: unknown;
}

export interface Response {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  ({ status, headers: { 'content-type': 'application/json', ...headers }, body });

export const error = (status: number, code: string, headers: Record<string, string> = {}): Response =>
  json(status, { error: code }, headers);

export function header(req: Request, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(req.headers ?? {})) if (k.toLowerCase() === want) return v;
  return undefined;
}
