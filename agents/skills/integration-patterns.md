# Integration patterns
<!-- msn:skill version=1.0.0 keywords="webhook, oauth, payment gateway, external api, sdk, sync, third-party, provider" paths="**/integrations/**, **/adapters/**, **/webhooks/**" -->

Integrate third-party systems behind adapters so the domain stays testable and failures stay contained.

## Guidance
- One adapter per provider behind an interface owned by this codebase; map provider errors to the platform's error vocabulary.
- Outbound: timeouts on every call, bounded retries with exponential backoff and jitter only for idempotent requests, idempotency keys for writes, respect rate limits (429 / Retry-After).
- Inbound webhooks: verify the signature and timestamp, respond fast, process asynchronously, de-duplicate by event id.
- OAuth: PKCE for public clients, validate state and nonce, store refresh tokens encrypted, rotate on use.
- Payments: never store card data; amounts in minor units; reconcile with the provider's events, not only the synchronous response.
- Sync jobs: incremental with a cursor, resumable, conflict policy documented.
- Tests use recorded fixtures or a local fake of the provider, including error, timeout and duplicate-delivery paths.
