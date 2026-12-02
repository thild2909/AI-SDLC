# C4 — Container diagram (payments)

Every container below must correspond to a deployable in the repository (one per directory under `apps/`), plus the
datastores they use. Redis was removed (ADR-0005); the outbox publisher retry/dead-letter policy is ADR-0007.

```mermaid
C4Container
  title Payments platform — containers

  Person(merchant, "Merchant", "Integrates with the payments API")
  System_Ext(psp, "Card processor", "Authorises and captures card payments")

  System_Boundary(payments, "Payments") {
    Container(api, "API", "TypeScript, Node (apps/api)", "Charges, refunds and settlement reports over HTTPS")
    Container(worker, "Settlement worker", "TypeScript, Node (apps/worker)", "Publishes the outbox (retries + outbox_dead_letter), posts ledger entries, builds reports")
    ContainerDb(db, "Postgres", "PostgreSQL 16", "Charges, outbox, outbox_dead_letter, ledger, reports")
  }

  Rel(merchant, api, "Uses", "HTTPS/JSON")
  Rel(api, db, "Reads/writes", "SQL")
  Rel(worker, db, "Reads outbox, writes ledger and dead letters", "SQL")
  Rel(api, psp, "Captures/refunds", "HTTPS")
```

Not determinable from the repository (left explicit rather than guessed): the PostgreSQL major version above is
carried over from the previous diagram — no deployment manifest in this repo pins it; the card-processor integration
(`Rel(api, psp)`) has no client code in apps/api yet.
