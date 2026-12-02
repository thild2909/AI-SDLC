/** Runtime loading of the repo `api/proto/` contracts with @grpc/proto-loader (no generated TS code). */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const LOADER_OPTIONS: protoLoader.Options = { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true };

const cache = new Map<string, grpc.GrpcObject>();

export function loadProtos(protoDir: string): grpc.GrpcObject {
  const hit = cache.get(protoDir);
  if (hit) return hit;
  const files = ['msn/common/v1/common.proto', 'msn/platform/v1/platform.proto', 'msn/guard/v1/guard.proto', 'msn/orchestrator/v1/orchestrator.proto', 'msn/platform/v1/project.proto'];
  for (const f of files) if (!existsSync(resolve(protoDir, f))) throw new Error(`proto file ${f} not found under ${protoDir} (set MSN_PROTO_DIR)`);
  const def = protoLoader.loadSync(files, { ...LOADER_OPTIONS, includeDirs: [protoDir] });
  const obj = grpc.loadPackageDefinition(def);
  cache.set(protoDir, obj);
  return obj;
}

type Ctor = grpc.ServiceClientConstructor;
export function serviceCtor(protos: grpc.GrpcObject, path: string): Ctor {
  let cur: unknown = protos;
  for (const p of path.split('.')) cur = (cur as Record<string, unknown>)?.[p];
  if (typeof cur !== 'function' || !(cur as Ctor).service) throw new Error(`gRPC service ${path} not found in loaded protos`);
  return cur as Ctor;
}

/** Promisified unary call with deadline. */
export function unary<Req, Res>(client: grpc.Client, method: string, req: Req, deadlineMs: number, metadata?: grpc.Metadata): Promise<Res> {
  return new Promise((resolvePromise, reject) => {
    const fn = (client as unknown as Record<string, (r: Req, m: grpc.Metadata, o: grpc.CallOptions, cb: (e: grpc.ServiceError | null, r: Res) => void) => void>)[method];
    if (typeof fn !== 'function') { reject(new Error(`no gRPC method ${method}`)); return; }
    fn.call(client, req, metadata ?? new grpc.Metadata(), { deadline: new Date(Date.now() + deadlineMs) }, (e, r) => (e ? reject(e) : resolvePromise(r)));
  });
}
