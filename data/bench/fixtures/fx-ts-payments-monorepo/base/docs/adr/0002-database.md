# ADR-0002: Postgres as the system of record

- Status: Accepted
- Date: 2025-03-02

## Decision
Postgres is the single datastore in production. `packages/db` uses the SQL subset shared by Postgres and SQLite so that
local development and tests run on `node:sqlite` without a server. Schema changes are SQL migrations in
`packages/db/migrations/NNN_name.sql`, applied in order exactly once (`schema_migrations`).
