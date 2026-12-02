# payments-monorepo

Dependency-free TypeScript monorepo (Node >= 22.18 runs `.ts` directly via type stripping; erasable syntax only,
relative imports carry the `.ts` extension).

| workspace            | what                                                                                   |
|----------------------|----------------------------------------------------------------------------------------|
| packages/contracts   | event contracts (`src/events/*.v1.ts`) + validators (zod-like `src/validate.ts`)        |
| packages/money       | ISO-4217 currency table (minor-unit exponents), formatting                              |
| packages/crypto      | envelope encryption for secrets at rest (AES-256-GCM)                                   |
| packages/db          | `openDb()` (node:sqlite locally / in tests, Postgres in production), SQL migrations     |
| apps/api             | HTTP API: pure async handler `handle(ctx, req)` in `src/app.ts`, routes in `src/routes` |
| apps/worker          | outbox publisher, settlement ledger consumer, settlement reports                        |

Commands (no package manager needed; `npm run <x>` works too):

    node scripts/test-all.ts        # every workspace's node:test suite   (≙ pnpm -r test)
    node scripts/check-deps.ts      # dependency rules                     (≙ dependency-cruiser)
    node scripts/check-contracts.ts # contract registry check              (stands in for tsc --noEmit; no tsc here)

Rules (enforced by `scripts/check-deps.ts`): apps import packages only through the package entry
(`packages/<name>/src/index.ts`), apps never import each other, packages never import apps, only `node:` builtins.

Requests are authenticated by the `x-merchant-id` header (set by the gateway); every resource is merchant scoped.
Money is stored and transported as integer minor units (`amount_minor`) with an ISO-4217 `currency`.
Architecture decisions: `docs/adr/`. Container diagram: `docs/architecture/c4-container.md`.
