# Exports

Bulk exports are served by the API (not by ad-hoc SQL against production).

| Export | Route | Status |
|---|---|---|
| Stock levels per warehouse (CSV) | `GET /exports/stock.csv` | requested by ops — not implemented yet |

Requirements from ops: one row per item stocked in the warehouse, spreadsheet-safe (people open these files in
Excel), and it has to work for WH-1, our largest warehouse (~600k stock rows).
