# Sequence modeling

Describe one critical interaction as a sequence diagram: who calls whom, in which order, synchronously or not.

## Guidance
- One scenario per diagram (happy path first; error and timeout paths as separate diagrams when they matter).
- Participants are people, systems, containers or components that already appear in the C4 views; name them identically.
- Every message has an integer `order`, a type (sync, async or reply) and a label naming the operation and payload (e.g. `POST /reset {email}`, `gRPC Impact`).
- Show retries, idempotency keys and approvals explicitly when the flow depends on them.
- Keep the model as the source of truth; the Mermaid `sequenceDiagram` is rendered from it.
