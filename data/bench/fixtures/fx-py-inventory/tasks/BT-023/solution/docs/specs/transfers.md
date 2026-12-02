# Spec: warehouse transfers

Clarified with operations (see the clarification log):

- **In transit**: stock leaves the source when the transfer is shipped and is *in transit* until the destination
  confirms receipt; in-transit stock is not available anywhere.
- **Partial receipt**: the destination may confirm fewer units; the difference is recorded as a `transfer_loss`
  stock movement with a mandatory reason.
- **Approval**: transfers above 1000 units must be approved by a user with role `ops_manager` before shipping.
- **Cancel**: only before shipping.

## State machine

```
draft --approve--> approved --ship--> shipped --receive--> received
  |  \______________ship (qty <= 1000)___^
  +--cancel--> cancelled <--cancel-- approved
```

| Action | From | Rules | Effect |
|---|---|---|---|
| create `POST /transfers` | – | item and both warehouses in the caller's org, different warehouses, quantity > 0 | `draft` |
| approve `POST /transfers/{id}/approve` | draft | caller has role `ops_manager` (else 403) | `approved` |
| ship `POST /transfers/{id}/ship` | draft (≤ 1000 units), approved | > 1000 units needs approval (409); source available ≥ quantity (409) | source −quantity (`transfer_out`), `shipped` |
| receive `POST /transfers/{id}/receive` `{quantity_received, reason?}` | shipped | 0 ≤ received ≤ quantity; reason required when short (422) | destination +quantity (`transfer_in`), −shortfall (`transfer_loss`, reason), `received` |
| cancel `POST /transfers/{id}/cancel` | draft, approved | | `cancelled` |

Any other transition → 409. Rows of another organisation → 404.
