import { openDb, type Db } from '../../../packages/db/src/index.ts';

export interface RiskService {
  /** External risk/fraud check; asynchronous (network call in production). */
  assess(input: { charge_id: string; amount_minor: number; kind: 'refund' }): Promise<'allow' | 'deny'>;
}

export interface Ctx {
  db: Db;
  /** epoch milliseconds */
  now(): number;
  /** new unique id with the given prefix (ch, evt, ...) */
  id(prefix: string): string;
  risk: RiskService;
  /** DNS resolution of outbound hostnames (injected so tests never touch the network) */
  resolveHost(host: string): Promise<string[]>;
  /** 32-byte key for packages/crypto envelopes (secrets at rest) */
  secretsKey: Uint8Array;
}

export const DEFAULT_NOW = Date.parse('2026-01-15T10:00:00.000Z');

/** Context with deterministic defaults (tests, local dev); main.ts overrides everything from the environment. */
export function createCtx(over: Partial<Ctx> = {}): Ctx {
  let seq = 0;
  return {
    db: over.db ?? openDb(),
    now: over.now ?? (() => DEFAULT_NOW),
    id: over.id ?? ((prefix: string) => `${prefix}_${String(++seq).padStart(4, '0')}`),
    risk: over.risk ?? { assess: async () => 'allow' },
    resolveHost: over.resolveHost ?? (async () => ['93.184.216.34']),
    secretsKey: over.secretsKey ?? new Uint8Array(32).fill(7),
  };
}
