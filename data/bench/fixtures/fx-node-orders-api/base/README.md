# fx-node-orders-api

Benchmark fixture: a small orders API written in TypeScript that runs on Node >= 22.18 without any dependency
(type stripping; only erasable TypeScript syntax — no enums, namespaces or parameter properties).

    npm test                          # node --test "test/**/*.test.ts"
    node scripts/migrate.ts up        # apply migrations/ to DATABASE_PATH (default .data/dev.sqlite)
    node scripts/migrate.ts down [N]  # revert the last N migrations (default 1)

Layout: `src/db.ts` (in-memory tables), `src/modules/orders/*` (repository + routes), `src/app.ts` (pure request
handler `handle(request)` used by the tests; `src/server.ts` binds it to node:http). The sqlite store lives in
`src/sql/` (node:sqlite): `database.ts` opens it, `migrator.ts` runs the `migrations/NNN_name.ts` modules (each
exports `up(db)` / `down(db)`; applied names are tracked in `schema_migrations`).
