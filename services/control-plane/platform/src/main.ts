/** Entry point: NestJS + Fastify (REST /v1, tRPC /trpc, /healthz /readyz /metrics) and the gRPC server (MSN_PLATFORM_GRPC_PORT). */
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule, configureApp, createAdapter } from './app.module.js';
import { DrainState } from './api/http.js';
import type { PlatformConfig } from './config/config.js';
import { PLATFORM_CONFIG } from './tokens.js';

async function main() {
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
    process.stdout.write(`msn-platform stopped (${signal})\n`);
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
  process.stdout.write(`msn-platform listening http :${cfg.MSN_PLATFORM_HTTP_PORT} grpc :${cfg.MSN_PLATFORM_GRPC_PORT}\n`);
}

main().catch((e) => { process.stderr.write(`msn-platform failed to start: ${e instanceof Error ? e.stack : String(e)}\n`); process.exit(1); });
