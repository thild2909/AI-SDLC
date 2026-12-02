# Knowledge Infrastructure

> LLM = reasoning engine · Knowledge = trusted information · Harness = execution & control.

Agents should not reason from model priors about *this* organization and *this* project. They reason over
**versioned, approved, role-scoped knowledge**. Each agent's context gets only the knowledge its role needs.
Verified lessons flow back into that knowledge.

## 1. Five knowledge bases × twelve SDLC domains

| KB | What it holds | Source of truth (store) |
|---|---|---|
| **Organization** | coding standards, approved tech stack, license policy, security policy, compliance controls | `knowledge.items` (`project_id IS NULL`) |
| **Project** | business/PRD/UX/design/architecture/API/ERD/test plan/runbooks, uploaded documents, code index, graph | `knowledge.items`, `knowledge.sources` + `chunks`, `knowledge.code_chunks`, `kg.*`, `arch.adrs`, `work.spec_requirements` |
| **Agent** | role definitions, skills, context templates, memory profiles | `agents.skills`, `ctx.templates`, `data/memory-profiles` |
| **Harness** | policy bundles, guard settings, tool catalog | `policy.bundle_settings` (+ `_history`) |
| **Learning** | verified failures, corrections, success patterns, evaluations, tool experience | `memory.memory_units` (domain `learning` / `failure` / `negative` / `verification`) |

The 12 SDLC domains (`knowledge.domains`, `msn_ai.knowledge.kb.domains.SdlcDomain`) are: business, requirement,
product, architecture, design, technical, codebase, data, testing, security, devops, operational. Each item, chunk,
KG node (`kg.nodes.sdlc_domain`) and memory (`memory.memory_units.sdlc_domain`) carries one of these domains.

**The stores stay where they are.** `knowledge.catalog` (a `security_invoker` view, so RLS still applies) unions
them into one listing with `ref`, `kb`, `sdlc_domain`, `status` and `version`. Ref prefixes: `ki:`, `ks:`, `mem:`,
`adr:`, `req:`, `skill:`, `policy:`, `ctxtpl:`.

## 2. Storage (PostgreSQL 16 + pgvector; migrations 0050, 0053)

- `knowledge.items` holds the identity, status and pinned `approved_version`.
  - Status moves draft → proposed → approved → superseded | retired.
  - Organization KB ⇔ `project_id IS NULL`.
  - Content is typed per `item_type` (25 types, `knowledge/kb/content.py`). The policy types are strict models
    (`policy_models.py`).
- `knowledge.item_versions` is **immutable**: UPDATE/DELETE are revoked. A content hash dedupes identical
  versions.
- `knowledge.relations` holds typed edges: `decomposed_into`, `implemented_by`, `produces`, `verified_by`,
  `execution_result`, `derived_from`, `constrains`, `supersedes`, `references`, `applies_to`, `documents`, `covers`.
  Traversal uses a recursive CTE, is cycle-safe, and is capped at depth 6. No Neo4j.
- `knowledge.sources` → `knowledge.chunks`: uploaded documents. Original bytes go to the BlobStore. Each chunk
  carries `embedding vector(256)` (HNSW) and `tsv` (GIN), and since 0053 also safety-scan `flags`.
- `knowledge.code_chunks` persists the code index, so it survives restarts.
- `knowledge.role_domain_access` is the role × domain matrix (read | write).
  - It has `global_msn` defaults; a tenant's rows replace the defaults for that role.
  - Since 0053, tenants can read the defaults but can write only their own rows.
- `knowledge.projection_cursors` is the stage-gate projector cursor.
- `memory.learning_effectiveness` (view) gives, per learning memory, its injected runs, the success rate with it,
  and the role baseline.

All tenant tables use RLS + FORCE through `tenant_tx`.

## 3. Least privilege + just-in-time context

```
AssembleInput(agent_role, task) ─► ContextEngine
   ├─ template sources (data/context-templates/<role>.<task>.json) … + "knowledge" (knowledge_domains, include_unapproved)
   ├─ KnowledgeProvider = KnowledgeRetriever
   │     domains = role-readable (role_domain_access) ∩ template.knowledge_domains
   │     hybrid search (pgvector cosine ⊕ ts_rank_cd, RRF) · approved first · token budget
   │     framed as REFERENCE (never instruction) · quarantine scan · leak guard drops non-readable domains
   ├─ graph = RoleScopedGraph(KG)   → KG facts outside the role's domains are dropped
   └─ memory = ManagerMemoryRetriever → learning items filtered by content.applicable_roles
```

Every packaged item is tagged with `kb` and `sdlc_domain`. These tags land in the context manifest (`ctx.manifests`),
so it is auditable which knowledge each run saw.

## 4. Knowledge flow across the SDLC (stage-gate projector)

The platform `src/knowledge/stage-gate.ts` turns approved stage outputs into **proposed** knowledge versions, which
a human approves:

| Event | Knowledge |
|---|---|
| `spec.approved` | `prd` (requirement) + `wi:` `decomposed_into` chain |
| `architecture.adr_accepted` | `technical_decision` `ADR-n` + `architecture_constraint` draft |
| `architecture.version_current` | `system_design` |
| design review approved | `ux_flow` / `wireframe` / `erd` / `system_design` |
| QA sign-off | `test_plan` + `test_case` per AC (`verified_by`, `covers`, `execution_result`) |
| release / deployment | `operational_note` + environment `runbook` |
| `incident.resolved` | `operational_note` |

Together with traceability (`docs/modules/traceability.md`) this gives the chain
REQ → US → TASK → code → TEST → result.

## 5. Enforcement: knowledge as gates

- **Organization policy** (`msn_ai.review.org_policy`): the `sca` check reads the approved `tech_stack` and
  `license_policy` (`PgPolicySource`, 60 s cache). It reports forbidden or hold technologies, forbidden licenses and
  packages, and a competing dependency (for example adding MongoDB when PostgreSQL is the approved database).
- **ADR conformance** (`msn_ai.review.adr_conformance`, check method `architecture_rules`): an approved
  `architecture_constraint` (require / forbid / applies_to_paths) is checked against the diff, and its findings are
  tied to the ADR. Gate G2 watches `architecture_rules`.

## 6. Learning Knowledge loop

```
1 capture      harness CaptureTaskEnd (episode: attributions, tool_calls, touched_paths)
2 extract      failure-signature@1 · success-pattern@1 · tool-experience@1 (rule-based, no LLM)
3 attribute    FailureAttributionEngine (12 classes, root cause)
4 propose      LessonProposer (LLM optional) → shadow candidate, llm_proposed, confidence ≤ 0.6
5 validate     human only (agents / system refused) with evidence
6 promote      project → tenant scope (promote_scope) after the leakage check (project ids, paths, URLs, emails…)
7 improve      L1 inject (memory profiles: learning slot, status_in validated|approved, applicable_roles)
               L2 Loop C (skill "Lessons" / profile version + SE-Memory eval case, evaluation-gated)
               L3 fine-tuning: out of scope (datasets can be exported from approved learnings later)
   measure     memory.learning_effectiveness → flag_ineffective disputes learnings with no uplift
```

`LearningRecord` (`msn_ai.learning.record`) fields: `learning_id`, `kind`, `project_id`, `agent_type`
(`applicable_roles`), `failure_type`, `root_cause`, `lesson`, `recommended_action`, `evidence`, `confidence`,
`validation_status` (memory lifecycle), `scope`, `version` (memory versions).

## 7. APIs

- AI service HTTP (`msn_ai.http_api`)
  - `/v1/knowledge/*`: domains, catalog, items (+ versions, approve, supersede, retire), relations (+ traverse),
    sources (ingest), search, access.
  - `/v1/learning/*`: list, propose, validate, promote-scope, to-loop-c, effectiveness, flag-ineffective.
- Platform tRPC `knowledge.*`: catalog, items, relations, accessMatrix, sources.upload (blob → AI ingest),
  syncStageGate. Approve requires a human lead, approver or admin.
- Console `/knowledge`: Overview, Catalog, Items, Documents, Access matrix and Learning tabs; item detail with version
  history and relations.

## 8. Known limits / next steps

- The embedding dimension is fixed at 256 (hashing/gateway). Moving to a real embedding model needs a dimension
  migration plus a full re-embed.
- `knowledge.item_versions` has no stored embedding or tsv. Item scoring runs over a bounded candidate pool
  (400 items, LRU-cached embeddings).
- A tenant override cannot express "this role reads nothing" (an empty override resets to the default).
- The PDF fallback without `pypdf` does not decode font encodings.
- License data comes from the npm lockfile only; `trial` technologies produce no finding.
- `flag_ineffective` runs with every memory sweep (MSN_LEARNING_FLAG_INEFFECTIVE*) and on demand over HTTP.
- The stage-gate cursor is persisted in `knowledge.projection_cursors` (0053); until 0053 is applied it falls back to
  memory.
- Safety-scan flags of chunks are recomputed at retrieval; `knowledge.chunks.flags` (0053) is not written yet.
- Every DB pool fails fast: Python `connect_timeout` 5 s, pool wait 10 s, TCP keepalive
  (`MSN_DB_CONNECT_TIMEOUT_S` / `MSN_DB_POOL_TIMEOUT_S`); Go harness `ConnectTimeout` 5 s. A paused or unreachable
  Postgres makes calls fail and retry; it no longer hangs tasks.
