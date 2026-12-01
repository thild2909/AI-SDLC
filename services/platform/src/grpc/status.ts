/**
 * Rich gRPC errors: a `google.rpc.Status` carrying `msn.common.v1.Error` (as google.protobuf.Any) in the
 * `grpc-status-details-bin` trailer, so Go/Python callers can read the domain ErrorCode (`status.Details()`).
 * Hand-encoded protobuf (three tiny messages) to avoid a protobufjs dependency.
 */
import * as grpc from '@grpc/grpc-js';
import type { ErrorCode } from '../common/contracts.js';
import { GRPC_STATUS, toPlatformError } from '../common/errors.js';

/** msn.common.v1.ErrorCode numeric values (common.proto). Checked against the loaded proto in tests. */
export const ERROR_CODE_NUMBER: Record<ErrorCode, number> = {
  TIMEOUT: 1, UPSTREAM_TRANSIENT: 2, UPSTREAM_BROKEN: 3, PERMISSION_DENIED: 10, POLICY_DENY: 11, NEED_LOGIN: 12, BAD_INPUT: 13, NOT_FOUND: 14,
  RATE_LIMITED: 15, PLATFORM_BLOCKED: 16, BUSY: 17, CONFLICT: 18, CONSENT_REQUIRED: 20, APPROVAL_REQUIRED: 21, BUDGET_EXHAUSTED: 30,
  SANDBOX_NOT_ATTESTED: 31, STALE_FENCING_TOKEN: 32, BLOCKED_SPEC: 33, INTERNAL: 34,
};

function varint(n: number): number[] {
  const out: number[] = [];
  let v = BigInt.asUintN(64, BigInt(Math.trunc(n)));
  do { let b = Number(v & 0x7fn); v >>= 7n; if (v > 0n) b |= 0x80; out.push(b); } while (v > 0n);
  return out;
}
const tag = (field: number, wire: number) => varint((field << 3) | wire);
const lenField = (field: number, bytes: Uint8Array | number[]) => [...tag(field, 2), ...varint(bytes.length), ...bytes];
const strField = (field: number, s: string) => (s ? lenField(field, [...Buffer.from(s, 'utf8')]) : []);
const intField = (field: number, n: number) => (n ? [...tag(field, 0), ...varint(n)] : []);

export function encodeCommonError(e: { code: ErrorCode; message: string; hint?: string; retryable: boolean }): Buffer {
  return Buffer.from([...intField(1, ERROR_CODE_NUMBER[e.code]), ...strField(2, e.message), ...strField(3, e.hint ?? ''), ...intField(4, e.retryable ? 1 : 0)]);
}
export function encodeRpcStatus(code: number, message: string, details: Array<{ typeUrl: string; value: Buffer }>): Buffer {
  const anyBytes = (d: { typeUrl: string; value: Buffer }) => [...strField(1, d.typeUrl), ...lenField(2, [...d.value])];
  return Buffer.from([...intField(1, code), ...strField(2, message), ...details.flatMap((d) => lenField(3, anyBytes(d)))]);
}

/** Decoder for tests / diagnostics: returns the msn.common.v1.Error inside a google.rpc.Status. */
export function decodeStatusDetails(buf: Buffer): { code: number; message: string; error?: { code: number; message: string; hint: string; retryable: boolean } } {
  const read = (b: Buffer) => {
    const fields: Array<{ f: number; v: number | Buffer }> = [];
    let i = 0;
    const rv = () => { let r = 0n; let s = 0n; for (;;) { const x = b[i++]!; r |= BigInt(x & 0x7f) << s; s += 7n; if (!(x & 0x80)) break; } return Number(r); };
    while (i < b.length) {
      const k = rv(); const f = k >> 3; const w = k & 7;
      if (w === 0) fields.push({ f, v: rv() });
      else if (w === 2) { const l = rv(); fields.push({ f, v: b.subarray(i, i + l) }); i += l; }
      else throw new Error(`unsupported wire type ${w}`);
    }
    return fields;
  };
  const st = read(buf);
  const out: ReturnType<typeof decodeStatusDetails> = { code: Number(st.find((x) => x.f === 1)?.v ?? 0), message: String(st.find((x) => x.f === 2)?.v ?? '') };
  for (const d of st.filter((x) => x.f === 3)) {
    const any = read(d.v as Buffer);
    if (String(any.find((x) => x.f === 1)?.v) !== 'type.googleapis.com/msn.common.v1.Error') continue;
    const e = read((any.find((x) => x.f === 2)?.v as Buffer) ?? Buffer.alloc(0));
    out.error = { code: Number(e.find((x) => x.f === 1)?.v ?? 0), message: String(e.find((x) => x.f === 2)?.v ?? ''), hint: String(e.find((x) => x.f === 3)?.v ?? ''), retryable: Number(e.find((x) => x.f === 4)?.v ?? 0) === 1 };
  }
  return out;
}

/** Thrown error → grpc ServiceError with status code + `grpc-status-details-bin` (msn.common.v1.Error). */
export function toServiceError(e: unknown): Partial<grpc.ServiceError> {
  const pe = toPlatformError(e);
  const code = GRPC_STATUS[pe.code] ?? grpc.status.INTERNAL;
  const message = pe.code === 'INTERNAL' ? `internal error: ${pe.message}`.slice(0, 500) : pe.message;
  const md = new grpc.Metadata();
  md.set('grpc-status-details-bin', encodeRpcStatus(code, message, [{ typeUrl: 'type.googleapis.com/msn.common.v1.Error', value: encodeCommonError({ code: pe.code, message, hint: pe.hint ?? pe.reason ?? '', retryable: pe.retryable }) }]));
  md.set('msn-error-code', pe.code);
  return { code, details: message, metadata: md };
}
