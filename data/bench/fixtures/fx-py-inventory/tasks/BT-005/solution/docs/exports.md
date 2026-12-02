# Exports

Bulk exports are served by the API (not by ad-hoc SQL against production).

| Export | Route | Status |
|---|---|---|
| Stock levels per warehouse (CSV) | `GET /exports/stock.csv?warehouse=<code>[&updated_since=<ISO-8601>]` | available (scope `inventory:read`) |

## Stock CSV

- Header `sku,name,warehouse,quantity,reserved,available,updated_at`; `available = quantity - reserved`; sorted by sku.
- RFC 4180: CRLF line endings, fields containing `,` `"` CR or LF are quoted, quotes doubled.
- Formula-injection guard: text fields (sku, name, warehouse) starting with `=`, `+`, `-` or `@` are prefixed with `'`.
- `updated_since` keeps rows with `updated_at >=` the given instant (offsets are converted to UTC); malformed → 422.
- Streamed: rows are fetched 1000 at a time (`cursor.fetchmany`) and written by a generator, so memory stays flat
  whatever the warehouse size.
