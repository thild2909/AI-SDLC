# Module: Architecture & Diagrams

Per-project system designs: C4 (context / container / component), sequence, data-flow, ERD, API and deployment diagrams with
**immutable, content-hashed versions**, a **server-side diff**, **ADRs** with a status lifecycle, and **component → code links**.
Models are generated deterministically from the repository or drafted by the Architect Agent from a spec / work item.

| Layer | Where | Language |
|---|---|---|
| Data | `db/postgres/migrations/0017_architecture.sql` (schema `arch`) | SQL (RLS) |
| Architect Agent | `services/intelligence/ai/src/msn_ai/architecture/` · gRPC `msn.ai.v1.ArchitectureService` (`api/proto/msn/ai/v1/architecture.proto`) | Python |
| Platform API | `services/control-plane/platform/src/architecture/` · REST `/v1/architecture/*` · tRPC `architecture.*` (`src/trpc/architecture.router.ts`) | TypeScript / NestJS |
| Console | `apps/console/app/architecture`, `components/architecture/*`, `lib/architecture.ts`; section on `/work/[id]` | Next.js |
| Agent prose | `agents/roles/architect.{md,json}`, `agents/skills/{c4-modeling,adr-writing,sequence-modeling,erd-modeling}.md` | Markdown / JSON |

## Design

- **One typed model everywhere.** Every diagram is a JSON model (below) plus its Mermaid source. The platform validates the
  model (zod: unique ids, edges reference existing nodes, size caps), **normalises** it (sorted nodes/edges/tags, empty optionals
  dropped) and **re-renders the Mermaid itself** — Mermaid text coming from the agent is never stored as-is.
- **Immutable versions.** A version = summary + ordered diagrams. `content_hash = sha256(canonical{summary, [key, kind, title,
  modelHash, sources]})`. The app role can only `INSERT` versions/diagrams and `UPDATE` the approval columns
  (`status, approval_id, decided_by, decided_at`) — content updates and deletes are refused by the database (grants), not just by code.
- **Optimistic concurrency.** Saving requires `baseVersion = latest_version`; a stale base is `409 CONFLICT`
  (`STALE_BASE_VERSION`); an identical content hash is `400 NO_CHANGES`; a pending version blocks further saves (`409 BUSY`).
- **Risk-tiered approvals.** Documents carry a risk tier (default: the project's risk floor). **T2+**: every new version is stored
  as `pending_approval` and an **Inbox approval** is requested (`architecture:version:<doc>@<v>`, package pins the content hash,
  impact = diff totals + affected node ids; T4 → two-person rule). Only after an approver (≠ requester, Inbox rules) approves does
  it become `current` (previous → `superseded`); rejection/expiry → `rejected`. Lowering the tier of a T2+ document or archiving
  needs lead/approver/admin.
- **ADR lifecycle.** `proposed → accepted → superseded | deprecated` (`proposed → deprecated` too). Members create and edit
  proposed ADRs (revision + content hash; optimistic `revision`). **Accepting is never direct**: lead/approver/admin *requests*
  acceptance → Inbox approval `adr:accept:<adr>` pinning the ADR content hash → a different approver decides → the ADR becomes
  `accepted`, and the ADR it `supersedes` (must be accepted, same project) becomes `superseded` with `superseded_by`. A proposed
  ADR awaiting acceptance cannot be edited. Rejection keeps it `proposed` with `last_decision` recorded. Deprecation is a direct
  lead/approver/admin transition (cancels a pending acceptance item).
- **Approval → state.** Decisions are applied (a) right after the deciding transaction by an in-process subscription to
  `approval.decided` / `approval.expired`, with retries, and (b) lazily and idempotently on every read of the project's documents /
  ADRs (`reconcileProject`), so a restart or another platform instance never loses a decision. An approval whose pinned content hash
  no longer matches is treated as declined.
- **Server-side diff.** Diagrams matched by key (kind change = removed + added); nodes/edges matched by id; "changed" lists the
  changed fields (`technology`, `attributes.columns`, …). Totals per diagram and per version.
- **Untrusted content is data.** Spec / work-item text goes to the LLM inside nonce-delimited data envelopes; the LLM output is
  validated by Pydantic (one re-ask), ids re-slugged, dangling edges dropped with warnings, then validated again by the platform.
  If the LLM output is unusable, a deterministic rule twin produces a minimal model and the draft carries
  `llm_output_invalid: …` (generator `architect-rules@1`, never ADRs). Mermaid labels are entity-escaped so text can never add a
  `click` callback or `%%{init}%%` directive; the console draws its own SVG with React text nodes.

## Data model (`arch` schema, RLS forced, `tenant_isolation` policy on `app.tenant_id`)

| Table | Purpose |
|---|---|
| `arch.documents` | `document_id, tenant_id, project_id, title, description, risk_tier, status (active/archived), current_version, latest_version, work_item_id, created_by, …` |
| `arch.document_versions` | PK `(document_id, version)`; `parent_version, content_hash, summary, message, source (manual/repo/agent), generator, work_item_id, status (current/superseded/pending_approval/rejected), approval_id, decided_by, decided_at, created_by` — content immutable |
| `arch.diagrams` | PK `(document_id, version, diagram_key)`; `kind, title, model jsonb, mermaid, model_hash, sources[], position` — insert-only |
| `arch.adrs` | `adr_id, project_id, number (per project), title, status, context, options jsonb [{title, pros[], cons[]}], decision, consequences, supersedes_adr_id, superseded_by_adr_id, document_id, revision, content_hash, pending_approval_id, last_decision, source (manual/agent)` |
| `arch.adr_work_items` | ADR ↔ work item links |
| `arch.component_links` | `component_key` (diagram node id) → `repo, paths[], owners[], source (manual/extractor/kg/agent)`; unique per (project, component, repo) |

Diagram model (shared by Python, TS and console):

```json
{ "nodes": [{"id": "table:core.projects", "label": "core.projects", "type": "table", "technology": "PostgreSQL", "group": "core",
             "attributes": {"schema": "core", "columns": [{"name": "project_id", "type": "text", "pk": true, "nullable": false}]}, "tags": []}],
  "edges": [{"id": "fk:core.projects(tenant_id)->core.tenants", "from": "table:core.projects", "to": "table:core.tenants",
             "type": "fk", "label": "tenant_id", "attributes": {"columns": ["tenant_id"], "refColumns": ["tenant_id"]}}],
  "attributes": {} }
```

Node id conventions: `table:<schema>.<name>`, `svc:<pkg>.<Service>`, `msg:<pkg>.<Message>`, `enum:…`, `ctr:<container>`,
`ds:<datastore>`. Sequence edges carry an integer `order` and `type` sync | async | reply.

## Architect Agent (Python, gRPC `msn.ai.v1.ArchitectureService`)

- `GenerateFromRepo(scope, repo, kinds[erd|api|c4_container], use_knowledge_graph)` — `repo` is a **name** configured in the AI
  service (`MSN_ARCH_REPOS`, default `{"msn-aisdlc": <repo root>}`), never a path. Deterministic extractors:
  ERD from `db/postgres/migrations/*.sql` (CREATE/ALTER TABLE, columns, PK/UNIQUE/FK incl. inline `REFERENCES`, dollar-quoted
  blocks ignored), API from `api/proto/**/*.proto` (one diagram per package: services/RPCs/messages/enums), containers from
  `services/<plane>/<svc>` + `apps/*` with gRPC provider/consumer detection (Go/Python/TS/Rust) and datastore dependencies.
  Component → code links: container dirs, migration files of each table, `.proto` files; owners from `CODEOWNERS`; enriched with
  the code-intel / KG index (`msn_ai.knowledge`) when the repo is indexed for the tenant (`source=kg`). On this repo: ~110 tables,
  ~54 FKs, 8 proto packages, 14 containers in ~1.5 s.
- `DraftFromSpec(scope, title, spec_text, work_item_id, kinds, context, include_adrs)` — LLM via the Model Gateway
  (`msn_ai.core.llm`, FakeLLM in tests); generator `architect-llm@1` or the rule twin `architect-rules@1`.

## Platform API

REST (`/v1/architecture`, problem+json errors; tenant from the token):

| Method & path | Role | |
|---|---|---|
| `GET documents?projectId=&includeArchived=` | viewer | list (current/latest/pending version, diagram count) |
| `POST documents` | member | create (optional `initial.diagrams`) |
| `GET documents/{id}[?version=]` · `GET documents/{id}/versions[/{v}]` | viewer | detail: document, version, diagrams (model + mermaid), history |
| `PATCH documents/{id}` | member (lead+ to lower a T2+ tier / archive) | title, description, riskTier, status |
| `POST documents/{id}/versions` | member | `{baseVersion, summary, message, diagrams[], workItemId?}` → new immutable version (T2+: pending + Inbox approval) |
| `GET documents/{id}/diff?from=&to=` | viewer | server-side diff |
| `GET adrs?projectId=&status=&workItemId=` · `GET adrs/{id}` | viewer | |
| `POST adrs` · `PUT adrs/{id}` | member | create / edit proposed ADR (`revision`) |
| `POST adrs/{id}:request-acceptance` · `POST adrs/{id}:deprecate` | lead/approver/admin | lifecycle |
| `POST adrs/{id}/work-items` · `DELETE adrs/{id}/work-items/{wi}` | member | links |
| `GET links?projectId=&componentKey=` · `PUT links` · `DELETE links/{id}` | viewer / member | component → code |
| `POST generate` | member | `{projectId, repo, kinds, documentId?, title?, useKnowledgeGraph}` → Architect Agent |
| `POST draft` | member | `{workItemId, kinds, includeAdrs, documentId?}` → Architect Agent |
| `GET work-items/{id}` | viewer | ADRs + design versions for a work item |

tRPC `architecture.*` mirrors it (`documents.{list,get,create,update,saveVersion,diff}`, `adrs.{list,get,create,update,transition,linkWorkItem}`,
`links.{list,upsert,delete}`, `generateFromRepo`, `draftFromWorkItem`, `forWorkItem`).

Events (hash chain + outbox, `architecture.*`): `document_created`, `document_updated`, `version_saved`,
`version_approval_requested`, `version_current`, `version_rejected`, `adr_created`, `adr_updated`, `adr_acceptance_requested`,
`adr_accepted`, `adr_acceptance_declined`, `adr_superseded`, `adr_deprecated`, `adr_work_item_linked/unlinked`,
`component_linked/unlinked`; plus the Inbox's own `approval.requested/decided`.

Config: `MSN_ARCH_AI_ADDR` (default `localhost:50051`), `MSN_ARCH_AI_DEADLINE_MS` (180000). AI side: `MSN_ARCH_REPOS`.

## Console (`/architecture`)

Project picker → **Documents & diagrams** (list; viewer with diagram tabs; SVG renderer of the typed model — layered layout with
column wrapping, lifelines for sequence diagrams, keyboard-focusable nodes; search; **side panel** with properties, columns / RPCs /
fields, relations and **code links** (+ "Link code" for members); Mermaid source with copy; **history**; **Compare**: before/after
pictures with added green, removed red (dashed), changed amber, plus the change list; **Edit**: save a new version from JSON, document
settings) and **Decisions (ADRs)** (status filter, detail with options/pros/cons, request acceptance / deprecate for
lead/approver/admin, edit / supersede / link work items for members, Inbox notice while awaiting acceptance). Buttons:
**Generate from repo**, **Draft from work item** (prefilled from `?wi=`), **New document**. Controls follow the caller's roles (the
platform enforces). The work item page shows an **Architecture** section (linked ADRs, versions drafted for it, link to draft).

## Tests

- Platform: `test/architecture.test.ts` (model validation, canonical hashing, Mermaid escaping, diff algorithm, AI decoding) and
  `test/architecture.int.test.ts` (real Postgres + a fake Architect Agent on **real gRPC**: documents/versions, conflicts, diff, T2
  approvals via Inbox, ADR lifecycle incl. self-approval refusal and supersede, generate/draft, links, cross-tenant API 404s, RLS
  WITH CHECK + immutability grants, events on the hash chain).
- AI: `services/intelligence/ai/tests/architecture/` (extractors on the real repo files + synthetic SQL/proto edge cases, Mermaid
  injection, codelinks/KG, drafting with FakeLLM incl. invalid output → rule twin, gRPC round trip).
- Console: `test/architecture.test.ts` (layout per kind, ERD wrapping, sequence ordering, diff overlays, side-panel helpers, ADR
  action rules).

## Limits / open points

- The console draws the JSON model itself (no `mermaid` dependency); very large models are capped at 400 drawn nodes (search still
  finds the rest). Adding `mermaid` to the console would allow rendering the exact Mermaid source.
- "Generate from repo" reads repositories configured in the AI service (`MSN_ARCH_REPOS`); there is no SCM checkout of project
  repositories yet (same gap as the harness).
- Version approvals are applied by the platform instance that observes the decision or on the next read; there is no NATS consumer
  for `approval.decided` from other instances (reads reconcile).
