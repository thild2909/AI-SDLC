# ADR-0004: Contract-first, immutable event versions

- Status: Accepted
- Date: 2025-04-10

## Decision
Every event has a contract in `packages/contracts/src/events/<name>.v<N>.ts` (descriptor, TypeScript type, validator),
registered in `EVENT_VALIDATORS`. A published version is frozen: changes require a new version file. Contract changes
land before (or in an earlier commit than) the producer/consumer changes in apps.
