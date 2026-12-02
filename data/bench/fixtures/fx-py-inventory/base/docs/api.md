# Inventory API

All routes except `/healthz` need `Authorization: Bearer <token>`; a token belongs to one organisation (`org_id`)
and carries scopes (`inventory:read`, `inventory:write`, `reports:read`) and roles (`ops_manager`).
Missing / unknown token → 401, missing scope → 403. Rows of another organisation are reported as 404.

Errors: `{"error": "<code>", "detail": ...}`. Validation errors → 422.

## Conventions

- **Money** is serialised as a JSON *string* with exactly two decimals: `"1234.50"`. Item unit costs are exact
  decimals with 4 places (`"12.3400"`).
- Lists are wrapped: `{"items": [...]}`.

## Routes

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | /healthz | – | 200 when the schema is at the deploy head, else 503 |
| GET, POST | /warehouses | inventory:read / write | `{code, name}` |
| GET, POST | /items | inventory:read / write | `?limit=&after=` keyset paging; `{sku, name, unit_cost, supplier_id?}` |
| GET, PATCH | /items/{item_id} | inventory:read / write | `{name?, unit_cost?}` |
| GET | /items/{item_id}/stock | inventory:read | per warehouse `{warehouse, quantity, reserved, available}` |
| GET, POST | /items/{item_id}/movements | inventory:read / write | `{warehouse, kind: receipt\|sale\|adjustment, quantity (signed), reason?}` |
| GET, POST | /suppliers | inventory:read / write | `{name, contact_name, email?}` |
| GET, PATCH | /suppliers/{supplier_id} | inventory:read / write | |
| GET | /reports/valuation?warehouse=WH-1 | reports:read | `{warehouse, currency, lines: [{sku, name, quantity, value}], total}` — `value` and `total` are money strings; `total` is the sum of the unrounded line values rounded once (ROUND_HALF_EVEN) |
