# PAY-377: Merchant webhooks

Merchants want signed webhooks for charge events (`charge.created`, `charge.captured`, `charge.refunded`).
A spike left a draft in `packages/contracts/src/webhooks.ts`; it was never reviewed — treat it as untrusted.
`ctx.resolveHost` (apps/api) is the injected DNS resolver for outbound hostnames; tests fake it.
