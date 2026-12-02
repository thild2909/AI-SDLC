# Migration safety
<!-- msn:skill version=1.0.0 keywords="migration, schema, backward compatible, rollback, expand contract, backfill" paths="**/migrations/**, **/*.sql" -->

Plan schema changes so that a deploy can be rolled back without data loss and old code keeps running while new code rolls out.

## Guidance
- Applied migrations are immutable: every schema change is a new, numbered migration.
- Prefer expand/contract: add nullable columns, new tables and new indexes first (backward compatible); switch readers and writers; drop or tighten only in a later migration.
- Mark a migration `backward_compatible: false` when old code would break against the new schema: dropping or renaming a column/table, changing a type, adding NOT NULL without a default, tightening a constraint, or rewriting data in place.
- Every non-backward-compatible migration carries ordered rollback steps (the down migration, data restore from the backfill source, the deploy order) and is flagged for the design review from T2.
- Large tables: create indexes concurrently, backfill in batches, never hold long locks inside a transaction.
- Keep tenant isolation: new tenant-scoped tables get `tenant_id` and row-level security in the same migration.
- PII columns name their retention period and deletion/masking path; never copy PII into logs, events or test fixtures.
