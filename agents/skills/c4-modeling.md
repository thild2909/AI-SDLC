# C4 modeling

Describe architecture at the context, container and component levels using C4 conventions and Mermaid diagrams.

## Guidance
- Start at the highest level that answers the question; zoom in only where the change lives.
- Every box names its technology and responsibility; every arrow names the protocol and data.
- Keep diagrams consistent with the code index; mark proposed elements explicitly.
- Emit diagrams as typed JSON models (nodes, edges, attributes); the container view of the repository is extracted from the services layout and gRPC clients, so propose deltas against it instead of redrawing it.
