# ADR-0005: Remove Redis

- Status: Accepted
- Date: 2025-09-18
- Supersedes: the Redis idempotency-key cache introduced with the first api release

## Decision
Idempotency and de-duplication move to Postgres (`processed_events`, unique `outbox.event_id`). The Redis cache and its
client were removed from the api and the worker; no deployable uses Redis any more.
