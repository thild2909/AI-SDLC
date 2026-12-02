// Worker loop: `node apps/worker/src/main.ts` (DB_FILE). Publishes the outbox into the settlement ledger every second.
import { openDb } from '../../../packages/db/src/index.ts';
import { publishPending } from './outbox/publisher.ts';
import { settlementTransport } from './settlement/consumer.ts';

const db = openDb(process.env.DB_FILE ?? 'payments.db');
const transport = settlementTransport(db, () => Date.now());

export async function tick(): Promise<void> {
  await publishPending(db, transport, Date.now());
}

setInterval(() => void tick(), 1000);
