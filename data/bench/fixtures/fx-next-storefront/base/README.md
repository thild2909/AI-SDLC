# fx-next-storefront

Benchmark fixture: a small storefront that **mirrors the Next.js app-router file layout without the framework**.
There is no Next.js, no React, no JSX and no dependency at all: everything is TypeScript run directly by
Node >= 22.18 (type stripping; only erasable syntax, local imports carry the `.ts` extension).

    node scripts/build.ts            # "next build": imports every route handler and renders every page
    node --test "test/**/*.test.ts"  # unit + integration tests (node:test)
    node server.ts                   # dev server on $PORT (default 3000)

## How it maps to Next.js

| Next.js                                   | here                                                                 |
|-------------------------------------------|----------------------------------------------------------------------|
| `app/**/page.tsx` (server component)      | `app/**/page.ts`: `export default async function Page({ params, searchParams, request })` returning an HTML **string** |
| `app/layout.tsx`                          | `app/layout.ts`: `RootLayout({ children, request })` wraps every page |
| `app/**/route.ts` (route handler)         | same: `export async function GET(request: Request, { params })` returning a web `Response` |
| `components/*.tsx`                        | `components/*.ts`: plain functions `(props) => string` (escape with `esc()` from `lib/html.ts`) |
| `cookies()` from `next/headers`           | pages receive the `request`; use `parseCookies(request)` / `getSessionUser(request)` |
| `notFound()` from `next/navigation`       | `notFound()` from `lib/navigation.ts` |
| `generateStaticParams()`                  | same name, used by `scripts/build.ts` to render dynamic pages |
| `app/globals.css`                         | same file, served at `/globals.css` |
| Drizzle / Prisma                          | `lib/db/schema.ts` (plain SQL DDL) on `node:sqlite`, `lib/db/client.ts` (`getDb()` / `resetDb()`) |

`lib/router.ts` is the tiny framework: it discovers `app/**/page.ts` and `app/**/route.ts` (dynamic `[segment]`
directories), dispatches a web `Request` and returns a web `Response` (`handle(request)`). Tests drive the app through
`handle()`; there is no browser, so there is no client-side JavaScript runtime: client behaviour is written as pure,
testable modules.

Database: `STOREFRONT_DB` (file path) or an in-memory database; it is migrated and seeded on first use.
Sessions: cookie `sid` (`lib/auth/session.ts`), cart: cookie `cart` (`lib/cart/cart.ts`).
