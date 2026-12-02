# ADR-0007: Outbox publisher retry policy and dead-letter table

- Status: Accepted
- Date: 2025-11-04
- Refines: ADR-0003

## Context
A poison event (e.g. a consumer rejecting it permanently) was retried forever and hid real backlog in the dashboards.

## Decision
- A pending outbox event is attempted once and then **retried at most 5 times** (6 attempts in total).
- Exponential backoff: the delay before retry *n* (n = 1..5) is `min(30 s * 2^(n-1), 10 min)`, i.e. 30 s, 1 min,
  2 min, 4 min, 8 min. No delay may exceed 10 minutes.
- When the 5th retry fails, the event is **moved** to the table `outbox_dead_letter` (same event_id, type, version,
  aggregate_id, payload, attempts, last_error, plus dead_lettered_at) and removed from `outbox`, so it is never
  attempted again automatically. Operators replay dead letters manually.
- A successful attempt marks the row published, as before.

## Consequences
Needs a migration creating `outbox_dead_letter`. Alerting watches the dead-letter count.
