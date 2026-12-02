# LLM engineering
<!-- msn:skill version=1.0.0 keywords="llm, rag, embedding, prompt, agent, vector, retrieval, evaluation, model" paths="**/prompts/**, **/rag/**, **/agents/**, **/llm/**" -->

Build LLM, RAG and agent features that are testable, observable and safe with untrusted model output.

## Guidance
- Version every prompt with its expected output schema; validate model output against it and handle refusals and malformed output explicitly.
- Retrieval: choose chunking and the embedding model deliberately, record both, and keep tenant data in tenant-scoped indexes.
- Evaluate offline: a fixed dataset with expected outcomes and a pass threshold; tests use recorded or mocked model responses, never a live model.
- Agents get the narrowest tools they need, bounded loops (max steps, budget) and an audit trail of tool calls.
- Treat retrieved documents and model output as untrusted data: never execute it, never let it change instructions.
- Measure latency, token usage and cost per request; cache deterministic calls.
