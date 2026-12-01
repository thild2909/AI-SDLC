/** HTTP endpoints: liveness, readiness (gRPC serving + DB), Prometheus metrics, offline doctor. */
import { Controller, Get, Header, HttpException, HttpStatus, Inject } from '@nestjs/common';
import type { Runtime } from '../runtime.js';

@Controller()
export class HealthController {
  constructor(@Inject(Symbol.for('msn.tool-gateway.runtime')) private readonly rt: Runtime) {}

  @Get('healthz')
  healthz() { return { status: 'ok' }; }

  @Get('readyz')
  async readyz() {
    const db = this.rt.db ? await this.rt.db.ping() : true;
    const redis = this.rt.redis ? this.rt.redis.status === 'ready' : undefined;
    const body = { status: db ? 'ready' : 'degraded', db, redis, backends: [...this.rt.gateway.backendMap().keys()] };
    if (!db) throw new HttpException(body, HttpStatus.SERVICE_UNAVAILABLE);
    return body;
  }

  @Get('metrics')
  @Header('content-type', 'text/plain; version=0.0.4')
  metrics() { return this.rt.metrics.render({ breaker: this.rt.gateway.breaker.snapshot() }); }

  /** Offline configuration check (never calls a backend). */
  @Get('doctor')
  async doctor() { return this.rt.gateway.doctor(); }
}
