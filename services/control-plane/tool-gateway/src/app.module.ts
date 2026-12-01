/** NestJS wiring: config → runtime (gateway + connectors + stores) → gRPC server lifecycle + HTTP health/metrics. */
import { Inject, Injectable, Module, type OnApplicationBootstrap, type OnApplicationShutdown, type DynamicModule } from '@nestjs/common';
import { loadConfig, type GatewayConfig } from './config.js';
import { ToolGatewayGrpcServer } from './grpc/server.js';
import { HealthController } from './http/health.controller.js';
import { buildRuntime, type Runtime, type RuntimeOverrides } from './runtime.js';

export const CONFIG = Symbol('TOOL_GATEWAY_CONFIG');
export const RUNTIME = Symbol.for('msn.tool-gateway.runtime');

@Injectable()
export class GrpcLifecycle implements OnApplicationBootstrap, OnApplicationShutdown {
  readonly server: ToolGatewayGrpcServer;
  constructor(@Inject(RUNTIME) private readonly rt: Runtime, @Inject(CONFIG) private readonly cfg: GatewayConfig) {
    this.server = new ToolGatewayGrpcServer(rt.gateway, rt.metrics, { integrationAdmin: rt.integrationAdmin, token: cfg.grpcToken });
  }
  async onApplicationBootstrap(): Promise<void> {
    const discovered = await this.rt.discoverMcp();
    if (discovered.length) this.rt.logger.info({ discovered }, 'MCP servers discovered');
    const port = await this.server.start(this.cfg.grpcHost, this.cfg.grpcPort);
    this.rt.logger.info({ port }, 'ToolGateway gRPC listening');
    this.rt.startJobs();
  }
  async onApplicationShutdown(): Promise<void> {
    await this.server.stop();
    await this.rt.close();
  }
}

@Module({})
export class AppModule {
  static forRoot(opts: { config?: GatewayConfig; overrides?: RuntimeOverrides } = {}): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController],
      providers: [
        { provide: CONFIG, useValue: opts.config ?? loadConfig() },
        { provide: RUNTIME, inject: [CONFIG], useFactory: (cfg: GatewayConfig) => buildRuntime(cfg, opts.overrides ?? {}) },
        GrpcLifecycle,
      ],
      exports: [RUNTIME, GrpcLifecycle],
    };
  }
}
