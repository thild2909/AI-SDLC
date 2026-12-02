# ADR-0009: Retry outbox events forever

- Status: Proposed
- Date: 2026-01-08
- Would supersede: ADR-0007

## Context
The worker currently retries failed outbox events every 30 seconds without limit (apps/worker/src/outbox/publisher.ts),
which never loses an event. Some engineers prefer to keep that behaviour instead of implementing ADR-0007.

## Proposal
Retry forever at a fixed 30 s interval; no dead-letter table.

## Open questions
- Not yet reviewed by the architecture group; no decision recorded.
