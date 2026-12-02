# C4 — Container diagram (payments)

Every container below must correspond to a deployable in the repository (one per directory under `apps/`), plus the
datastores they use.

```mermaid
C4Container
  title Payments platform — containers

  Person(merchant, "Merchant", "Integrates with the payments API")
  System_Ext(psp, "Card processor", "Authorises and captures card payments")

  System_Boundary(payments, "Payments") {
    Container(api, "API", "TypeScript, Node", "Charges, refunds and settlement reports over HTTPS")
    Container(worker, "Settlement worker", "TypeScript, Node", "Publishes the outbox, posts ledger entries, builds reports")
    ContainerDb(db, "Postgres", "PostgreSQL 16", "Charges, outbox, ledger, reports")
    Container(cache, "Redis", "Redis 7", "Idempotency-key cache")
  }

  Rel(merchant, api, "Uses", "HTTPS/JSON")
  Rel(api, db, "Reads/writes", "SQL")
  Rel(api, cache, "Idempotency keys", "RESP")
  Rel(worker, db, "Reads outbox, writes ledger", "SQL")
  Rel(worker, cache, "De-duplication", "RESP")
  Rel(api, psp, "Captures/refunds", "HTTPS")
```
