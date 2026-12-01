// first: tracing bootstrap (instrumentations must hook `require` before gRPC / pg / http load)
import { tracing } from './instrument.js';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const app = await NestFactory.create<NestFastifyApplication>(AppModule.forRoot({ config }), new FastifyAdapter(), { logger: ['error', 'warn'] });
  await app.listen(config.httpPort, '0.0.0.0');
  // SIGTERM/SIGINT: Nest shutdown hooks (gRPC server stop, runtime close), then flush pending spans
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try { await app.close(); } finally {
      await tracing.shutdown().catch(() => {});
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

bootstrap().catch((e) => {
  // eslint-disable-next-line no-console
  console.error('tool-gateway failed to start', e);
  process.exit(1);
});
