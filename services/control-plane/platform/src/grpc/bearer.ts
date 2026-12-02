/**
 * Outbound gRPC bearer authentication: a client interceptor that adds `authorization: Bearer <token>` to every call.
 * Used for the Tool Gateway, which requires MSN_TOOL_GATEWAY_GRPC_TOKEN outside local/dev/test. No token → no header.
 */
import * as grpc from '@grpc/grpc-js';

export function bearerInterceptor(token: string): grpc.Interceptor {
  return (options, nextCall) => new grpc.InterceptingCall(nextCall(options), {
    start(metadata, listener, next) {
      if (!metadata.get('authorization').length) metadata.set('authorization', `Bearer ${token}`);
      next(metadata, listener);
    },
  });
}

/** Client options carrying the bearer interceptor (merged with `extra`). */
export function bearerClientOptions(token: string | undefined, extra: grpc.ClientOptions = {}): grpc.ClientOptions {
  return token ? { ...extra, interceptors: [...(extra.interceptors ?? []), bearerInterceptor(token)] } : extra;
}
