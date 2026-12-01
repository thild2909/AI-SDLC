/** Entry point: NestJS + Fastify (REST /v1, tRPC /trpc, /healthz /readyz /metrics) and the gRPC server (MSN_PLATFORM_GRPC_PORT). */
// Tracing first: it registers the ESM loader hook + instrumentations, so the application modules (gRPC, pg, http) are
// imported dynamically AFTER it (static imports are linked before any hook exists). No-op without an OTLP endpoint.
import { startTracing } from './tracing.js';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PlatformConfig } from './config/config.js';

const tracing = startTracing();

async function main() {
  await import('reflect-metadata');
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule, configureApp, createAdapter } = await import('./app.module.js');
  const { DrainState } = await import('./api/http.js');
  const { PLATFORM_CONFIG } = await import('./tokens.js');
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, createAdapter(), { bufferLogs: false, logger: ['error', 'warn'] });
  await configureApp(app);
  const cfg = app.get<PlatformConfig>(PLATFORM_CONFIG);
  await app.listen(cfg.MSN_PLATFORM_HTTP_PORT, cfg.MSN_PLATFORM_HTTP_HOST);
  const drain = app.get(DrainState);
  let stopping = false;
  // SIGTERM drain: readyz → 503 (LB stops routing), writes refused, in-flight requests finish, then shut down.
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    drain.draining = true;
    const until = Date.now() + cfg.MSN_SHUTDOWN_DRAIN_MS;
    while (Date.now() < until && drain.inflight > 0) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(0, until - Date.now()))));
    await app.close();
    await tracing.shutdown().catch(() => {}); // flush pending spans before exit
    process.stdout.write(`msn-platform stopped (${signal})\n`);
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
  process.stdout.write(`msn-platform listening http :${cfg.MSN_PLATFORM_HTTP_PORT} grpc :${cfg.MSN_PLATFORM_GRPC_PORT}\n`);
}

main().catch((e) => { process.stderr.write(`msn-platform failed to start: ${e instanceof Error ? e.stack : String(e)}\n`); process.exit(1); });
