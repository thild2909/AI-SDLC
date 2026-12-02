# ADR-0003: Transactional outbox for domain events

- Status: Accepted
- Date: 2025-04-10

## Decision
The api writes domain events to the `outbox` table in the same database transaction as the business row. The worker's
outbox publisher (`apps/worker/src/outbox/publisher.ts`) delivers pending rows to consumers (the settlement ledger
today). Consumers must be idempotent (`processed_events`), delivery is at-least-once.
Retry behaviour of the publisher: see ADR-0007.
