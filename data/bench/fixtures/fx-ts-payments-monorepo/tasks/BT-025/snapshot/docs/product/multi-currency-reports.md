# PAY-530: Settlement reports per currency

Merchants that charge in several currencies get a single settlement total that silently adds USD and EUR minor
units together (apps/worker/src/reports/settlement.ts takes the currency of the first charge).

- New `GET /v2/reports/settlements?period=YYYY-MM` → `{ period, totals: [{ currency, gross_minor, refunds_minor, net_minor }] }`
  (one entry per currency, sorted by currency code).
- `GET /v1/reports/settlements` keeps its shape for single-currency merchants and answers `409` with error code
  `MULTI_CURRENCY` when the period has more than one currency.
- Contract: `SettlementReportV2` type + `validateSettlementReportV2` exported from packages/contracts.
- Document both in apps/api/openapi.yaml. Reports already stored in the old shape must keep being served.
