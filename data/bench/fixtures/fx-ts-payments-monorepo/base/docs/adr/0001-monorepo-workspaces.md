# ADR-0001: Monorepo with workspace packages

- Status: Accepted
- Date: 2025-03-02

## Context
The API and the settlement worker share event contracts, money handling and database access.

## Decision
One repository with npm-style workspaces: `packages/*` (libraries) and `apps/*` (deployables). Each directory under
`apps/` is exactly one deployable container. Apps depend on packages only through the package entry point; apps never
depend on each other (enforced by `scripts/check-deps.ts`).

## Consequences
Shared code changes are atomic. The container diagram (`docs/architecture/c4-container.md`) must list one container per
directory under `apps/`.
