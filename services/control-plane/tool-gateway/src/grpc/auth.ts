/** Inbound gRPC bearer authentication (MSN_TOOL_GATEWAY_GRPC_TOKEN; mandatory outside local/dev/test, see config.ts). */
import { timingSafeEqual } from 'node:crypto';
import type * as grpc from '@grpc/grpc-js';

/** Constant-time check of `authorization: Bearer <token>` (same metadata key as the platform's gRPC server). */
export function bearerMatches(metadata: grpc.Metadata, token: string): boolean {
  const got = String(metadata.get('authorization')[0] ?? '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(got); const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
