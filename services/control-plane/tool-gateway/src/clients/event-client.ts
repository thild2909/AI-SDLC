/** msn.platform.v1.EventService.Append client → GatewayEventSink (audit events such as `tool.result_flagged`). */
import * as grpc from '@grpc/grpc-js';
import type { GatewayEvent, GatewayEventSink } from '../core/ports.js';
import { PLATFORM_PROTO, serviceCtor, unary } from './proto.js';
import { toStruct } from './struct.js';

export class GrpcEventSink implements GatewayEventSink {
  readonly client: grpc.Client;
  constructor(address: string, private readonly timeoutMs = 3_000, credentials = grpc.credentials.createInsecure(), private readonly bearerToken?: string) {
    const Ctor = serviceCtor(PLATFORM_PROTO, 'msn.platform.v1.EventService');
    this.client = new Ctor(address, credentials);
  }

  async emit(e: GatewayEvent): Promise<void> {
    const md = new grpc.Metadata();
    if (this.bearerToken) md.set('authorization', `Bearer ${this.bearerToken}`);
    await unary(this.client, 'Append', {
      event_type: e.eventType, tenant_id: e.tenantId, actor: e.actor, payload: toStruct(e.payload),
      project_id: e.projectId ?? '', task_id: e.taskId ?? '', correlation_id: e.correlationId ?? '', idempotency_key: e.idempotencyKey ?? '',
    }, this.timeoutMs, md);
  }

  close(): void { this.client.close(); }
}

/** In-memory sink (tests / no platform). */
export class InMemoryEventSink implements GatewayEventSink {
  readonly events: GatewayEvent[] = [];
  async emit(e: GatewayEvent) { this.events.push(structuredClone(e)); }
}
