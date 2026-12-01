/** Hash-chain primitives (docs/03 §15.1, docs/08 §4). Pure functions. */
import { canonicalJson, newId, sha256, systemClock, type Clock } from '../common/util.js';
import type { EventEnvelope } from '../common/contracts.js';

export const GENESIS_HASH = '0'.repeat(64);

/** What a producer hands to `append`. Ids, timestamps and hashes are filled in by the log. */
export interface AppendInput<P = unknown> {
  eventType: string; tenantId: string; actor: string; payload: P;
  eventVersion?: number; schemaRef?: string; eventId?: string; occurredAt?: string;
  correlationId?: string; causationId?: string; idempotencyKey?: string;
  projectId?: string; workItemId?: string; taskId?: string; executionId?: string;
}

export interface StoredEvent<P = unknown> extends EventEnvelope<P> { seq: number; prevHash: string; entryHash: string }

export interface ChainVerification {
  tenantId: string; ok: boolean; checked: number; headHash: string; brokenAtSeq?: number;
  reason?: 'entry_hash_mismatch' | 'prev_hash_mismatch' | 'head_mismatch' | 'count_mismatch';
}

type Hashable = Omit<StoredEvent, 'seq' | 'entryHash'>;

/** Fields covered by entry_hash. `seq` is DB-assigned and excluded; ordering is proven by prev_hash links. */
export function hashMaterial(e: Hashable): Record<string, unknown> {
  return {
    eventId: e.eventId, eventType: e.eventType, eventVersion: e.eventVersion, tenantId: e.tenantId,
    projectId: e.projectId, workItemId: e.workItemId, taskId: e.taskId, executionId: e.executionId,
    actor: e.actor, occurredAt: e.occurredAt, correlationId: e.correlationId, causationId: e.causationId,
    idempotencyKey: e.idempotencyKey, payload: e.payload, schemaRef: e.schemaRef, prevHash: e.prevHash,
  };
}

export const computeEntryHash = (e: Hashable): string => sha256(canonicalJson(hashMaterial(e)));

const EVENT_TYPE_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

export function buildEnvelope<P>(input: AppendInput<P>, clock: Clock = systemClock): Omit<StoredEvent<P>, 'seq' | 'prevHash' | 'entryHash'> {
  if (!input.tenantId) throw new Error('event.tenantId is required');
  if (!EVENT_TYPE_RE.test(input.eventType)) throw new Error(`event.eventType '${input.eventType}' must be <domain>.<event> (lower snake case)`);
  if (!input.actor) throw new Error('event.actor is required');
  const eventId = input.eventId ?? newId('evt');
  const eventVersion = input.eventVersion ?? 1;
  const occurredAt = new Date(input.occurredAt ?? clock.now().toISOString()).toISOString();
  // round-trip through JSON (what jsonb stores) so the hash computed now equals the hash on re-read
  const payload = (input.payload === undefined ? null : JSON.parse(JSON.stringify(input.payload))) as P;
  const env: Omit<StoredEvent<P>, 'seq' | 'prevHash' | 'entryHash'> = {
    eventId, eventType: input.eventType, eventVersion, tenantId: input.tenantId,
    actor: input.actor, occurredAt, correlationId: input.correlationId ?? eventId,
    payload, schemaRef: input.schemaRef ?? `${input.eventType}@v${eventVersion}`,
  };
  if (input.projectId) env.projectId = input.projectId;
  if (input.workItemId) env.workItemId = input.workItemId;
  if (input.taskId) env.taskId = input.taskId;
  if (input.executionId) env.executionId = input.executionId;
  if (input.causationId) env.causationId = input.causationId;
  if (input.idempotencyKey) env.idempotencyKey = input.idempotencyKey;
  return env;
}

/** Verifies ordered chain entries; the head record detects truncation of the tail. */
export function verifyEntries(tenantId: string, entries: StoredEvent[], head?: { lastHash: string; count: number }): ChainVerification {
  let prev = GENESIS_HASH;
  for (const e of entries) {
    if (e.prevHash !== prev) return { tenantId, ok: false, checked: entries.length, headHash: prev, brokenAtSeq: e.seq, reason: 'prev_hash_mismatch' };
    if (computeEntryHash(e) !== e.entryHash) return { tenantId, ok: false, checked: entries.length, headHash: prev, brokenAtSeq: e.seq, reason: 'entry_hash_mismatch' };
    prev = e.entryHash;
  }
  if (head) {
    if (head.count !== entries.length) return { tenantId, ok: false, checked: entries.length, headHash: prev, reason: 'count_mismatch' };
    if (head.lastHash !== prev) return { tenantId, ok: false, checked: entries.length, headHash: prev, reason: 'head_mismatch' };
  }
  return { tenantId, ok: true, checked: entries.length, headHash: prev };
}

/** NATS subject `msn.<tenant>.<domain>.<event>` (tokens sanitised: NATS forbids `.`, `*`, `>` and whitespace inside a token). */
export function subjectFor(e: { tenantId: string; eventType: string }): string {
  const tok = (s: string) => s.replace(/[.*>\s]/g, '_') || '_';
  const i = e.eventType.indexOf('.');
  const domain = i < 0 ? e.eventType : e.eventType.slice(0, i);
  const name = i < 0 ? 'event' : e.eventType.slice(i + 1);
  return `msn.${tok(e.tenantId)}.${tok(domain)}.${tok(name)}`;
}
