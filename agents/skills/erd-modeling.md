# ERD modeling
<!-- msn:skill version=1.0.0 keywords="schema, migration, table, erd" paths="**/migrations/**, **/*.sql" -->

Model persistent data as tables, columns and foreign keys, grounded in the migrations of the repository.

## Guidance
- The current ERD is extracted from `db/postgres/migrations/*.sql`; propose changes as a new version of the ERD, never by editing the extracted one by hand.
- Each table node carries its schema, columns (name, type, nullable, primary key, default, references) and the migration files that created or altered it.
- Each foreign key is an edge of type `fk` with the referencing and referenced columns.
- Tenant-scoped tables keep `tenant_id` and row-level security; call out any table that would break tenant isolation.
- Applied migrations are immutable: a schema change is a new migration, listed in the ADR or design note that motivates it.
