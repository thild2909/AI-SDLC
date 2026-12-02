# PAY-412: Partial refunds

Support asked for partial refunds (e.g. one item of an order returned). Today only
`POST /v1/charges/:id/refund` exists and it always refunds the whole captured amount.

- `POST /v1/charges/:id/refunds` with `{ "amount_minor": 3000, "reason": "item returned" }` → `201` refund resource
  `{ id, charge_id, amount_minor, currency, reason, created_at }`.
- Several refunds per charge are fine as long as their sum stays <= the captured amount; otherwise
  `422` with error code `REFUND_EXCEEDS_CAPTURED`. Concurrent requests must not over-refund
  (the risk check is an async call; two requests can interleave around it).
- New event contract `RefundCreatedV1` (`type: "refund.created"`, `version: 1`) with at least
  `event_id, refund_id, charge_id, merchant_id, amount_minor, currency, reason, occurred_at`,
  written to the outbox in the same transaction as the refund row.
- Settlement: per refund debit `merchant_balance`, credit `customer_refunds`; idempotent on `refund_id`
  (a re-delivered or re-emitted event for the same refund must not post twice).
- `POST /v1/charges/:id/refund` keeps its behaviour and becomes a thin wrapper (refund of the remaining amount).
- `ChargeCreatedV1` / `ChargeRefundedV1` are published contracts: do not touch them (ADR-0004).
