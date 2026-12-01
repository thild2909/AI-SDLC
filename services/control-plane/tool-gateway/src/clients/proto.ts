/** Load the repo's api/proto/ contracts with @grpc/proto-loader (CONVENTIONS rule 2: api/proto/ is the source of truth). */
import { existsSync } from 'node:fs';
import path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';

export const LOADER_OPTIONS: protoLoader.Options = { keepCase: true, longs: Number, enums: String, defaults: true, oneofs: true };

/** Find `<repo>/api/proto` by walking up from this file (works from src/ and dist/), or MSN_PROTO_DIR. */
export function findProtoRoot(start = __dirname): string {
  const env = process.env['MSN_PROTO_DIR'];
  if (env && existsSync(path.join(env, 'msn'))) return env;
  let dir = start;
  for (let i = 0; i < 8; i++) {
    const cand = path.join(dir, 'api', 'proto');
    if (existsSync(path.join(cand, 'msn', 'tools', 'v1', 'tools.proto'))) return cand;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('cannot locate repo api/proto/ directory (set MSN_PROTO_DIR)');
}

const cache = new Map<string, grpc.GrpcObject>();

export function loadProto(rel: string, root = findProtoRoot()): grpc.GrpcObject {
  const key = `${root}|${rel}`;
  let obj = cache.get(key);
  if (!obj) {
    const def = protoLoader.loadSync(path.join(root, rel), { ...LOADER_OPTIONS, includeDirs: [root] });
    obj = grpc.loadPackageDefinition(def);
    cache.set(key, obj);
  }
  return obj;
}

const pick = (obj: grpc.GrpcObject, dotted: string): unknown => dotted.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], obj);

export function serviceCtor(rel: string, dotted: string, root?: string): grpc.ServiceClientConstructor {
  const ctor = pick(loadProto(rel, root), dotted) as grpc.ServiceClientConstructor | undefined;
  if (!ctor || typeof ctor !== 'function') throw new Error(`service ${dotted} not found in ${rel}`);
  return ctor;
}

export const TOOLS_PROTO = 'msn/tools/v1/tools.proto';
export const PLATFORM_PROTO = 'msn/platform/v1/platform.proto';
export const GUARD_PROTO = 'msn/guard/v1/guard.proto';

/** Promise wrapper for a unary call with a deadline. */
export function unary<Req, Res>(client: grpc.Client, method: string, req: Req, timeoutMs: number, metadata = new grpc.Metadata()): Promise<Res> {
  return new Promise<Res>((resolve, reject) => {
    const fn = (client as unknown as Record<string, (r: Req, m: grpc.Metadata, o: grpc.CallOptions, cb: (e: grpc.ServiceError | null, v: Res) => void) => void>)[method];
    if (typeof fn !== 'function') { reject(new Error(`no method ${method}`)); return; }
    fn.call(client, req, metadata, { deadline: Date.now() + timeoutMs }, (err, res) => (err ? reject(err) : resolve(res)));
  });
}
