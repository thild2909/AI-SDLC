# ADR-0009: Retry outbox events forever

- Status: Rejected (2026-01-20) — ADR-0007 (Accepted) remains authoritative
- Date: 2026-01-08
- Would have superseded: ADR-0007

## Context
The worker retried failed outbox events every 30 seconds without limit (apps/worker/src/outbox/publisher.ts),
which drifted from the accepted ADR-0007.

## Proposal
Retry forever at a fixed 30 s interval; no dead-letter table.

## Outcome
Never accepted, so it does not supersede ADR-0007. The implementation was brought in line with ADR-0007
(5 retries, exponential backoff capped at 10 minutes, `outbox_dead_letter`).
