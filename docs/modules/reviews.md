# Module: Code & Reviews

Console route `/reviews`. A **change set** is a reviewable unit (a diff with revisions) linked to a task / work item.
Humans and agents discuss it in inline threads, the **Code Review Agent** produces structured findings, humans
approve under risk-tier rules, and the review service is the **producer of the security and docs evidence** that task
gates **G4** (`sast`, `sca`, `secret_scan`) and **GD** (`docs_links`, `api_docs_sync`) need — before this module nothing
produced them, so T2+ tasks could never reach done.

## Layers

| Layer | Where | What |
|---|---|---|
| Harness (Go) | `services/execution-plane/harness-runner/internal/loop/controller.go` | at completion records `workspace_diff` evidence: the task workspace `git diff` (capped at 4 MiB on whole-file boundaries) |
| Platform (TS) | `services/control-plane/platform/src/reviews/` | change sets, revisions, server-side diff parsing, threads, decisions + approval rules, agent runs, findings apply/reject, evidence recording, REST + tRPC |
| Platform gRPC | `src/grpc/server.ts` (`EvidenceService.Record`) | `workspace_diff` harness envelope → diff stored as a CAS artifact (`text/x-diff`), evidence bound to the task (supporting) |
| Tool Gateway (TS) | `src/connectors/github/operations.ts`, `src/tools/catalog.ts` | `github.pr_get` (`pr.get`, pulls.get) and `github.pr_files` (`pr.files`, paged pulls.listFiles) — SE0 reads, untrusted output |
| AI (Python) | `services/intelligence/ai/src/msn_ai/review/` | Code Review Agent: guard `ParseDiff` / `ScanSecrets`, rule checks, SCA, SAST, docs checks, one LLM pass; review feedback → Memory Engine |
| Contract | `api/proto/msn/review/v1/review.proto` | `CodeReviewService.Review`, `CodeReviewService.RecordFeedback` |
| Data | `data/advisories/<ID>.json` + `data/schema/advisory.schema.json` | offline advisory list (OSV-like), schema generated from the `Advisory` Pydantic model |
| DB | `db/postgres/migrations/0018_reviews.sql` (schema `review`) | see below |
| Console | `apps/console/app/reviews/**`, `components/reviews/**`, `lib/reviews.ts` | list, detail with diff / findings / traceability / security / activity tabs |

## Data model (`review.*`, RLS enabled + forced, `tenant_id = aeip_tenant()`)

| Table | Notes |
|---|---|
| `change_sets` | `source` harness \| github_pr \| manual, `source_ref` (`task:<id>` \| `owner/repo#n` \| `man_…`, unique per tenant), author + author kind, risk tier (from the task's work item), status open \| changes_requested \| approved \| merged \| closed, `current_revision` |
| `revisions` | immutable diff text (canonical re-rendering) + sha256 + stats; kind ingest \| reingest \| proposal; status active \| proposed \| superseded \| discarded; `finding_id` for proposals; limitations (e.g. truncated harness diff) |
| `files` | parsed files of a revision (old/new path, status, binary, +/−, hunks with numbered lines as JSON). Append-only (trigger) |
| `threads`, `comments` | anchor (revision, file, line, side old/new), open ⇄ resolved; comments are append-only; author kind human \| agent |
| `decisions` | append-only approve \| request_changes \| comment per revision, reviewer roles at decision time; `CHECK` forbids `agent` + `approve` |
| `analysis_runs` | Code Review Agent run per revision: status, LLM status, analyzers, summary (incl. whether the Rust guard was reachable) |
| `findings` | source analyzer \| llm \| security, rule id, severity, category, file, line, rationale, suggested patch, status open \| proposed \| applied \| rejected (+ reason, memory ref) |
| `security_checks` | one row per produced check with the evidence id/version it recorded |

## Flows

1. **Harness diff** — the harness records `workspace_diff`; the platform stores the diff in the blob store and emits
   `evidence.created`; the reviews module (in-process event hook) ingests it into the change set `task:<taskId>` (new
   revision if the diff changed) and runs the Code Review Agent. Manual re-ingest: `reviews.ingestHarness`.
2. **GitHub PR** — `reviews.ingestPullRequest({repo, number})` → Tool Gateway `pr.get` + `pr.files` (30 per page) →
   per-file patches reassembled as a git diff. Errors (App not installed, rate limit) are returned as such — no fallback.
3. **Diff parsing** happens on the server (`src/reviews/diff.ts`): files, hunks, context/add/del lines with old/new line
   numbers; hunk line counts are enforced (a removed line `--- x` is a deletion, not a header); malformed/truncated
   hunks are rejected; size limits 8 MiB / 3000 files.
4. **Threads** — anchored to a line that exists on that side of the revision; resolve / reopen; agents may comment
   (service token REST).
5. **Decisions / approval rules** (`src/reviews/rules.ts`): T0–T1 one approval; **T2 one human approver** (role
   approver \| lead \| admin); **T3+ two distinct human approvers (2-person rule)**. The author can never approve
   (`human:ann` = `user:ann` = `ann`), an agent can never approve (code + DB check), only approvals on the **current
   revision** count, an outstanding `request_changes` blocks. When a task-linked change set becomes approved, a `review`
   evidence (authority `human_review`) is bound to the task (verification).
6. **Code Review Agent** (`msn_ai.review.CodeReviewAgent`): deterministic analyzers first — guard `ParseDiff` (file list;
   local parser numbers lines), guard `ScanSecrets` on every added line (local Python rules if the guard is down, and the
   report says `guard_used=false`), rule checks (debug leftovers with a removal patch, TODO/FIXME in changed lines, large
   files, source changed without tests), **SCA** (manifests/lockfiles of npm, pnpm, yarn, pip/pyproject/poetry/uv, Go,
   Cargo checked offline against `data/advisories`; ranges at their lower bound), **SAST** (17 pattern rules on added
   lines: injection, eval, shell, unsafe deserialisation, disabled TLS, JWT none, weak hash/random, XSS sinks, CORS *),
   **docs_links** (empty links, links to files the change deletes) and **api_docs_sync** (public API changed ⇒ README /
   docs / changelog must change). Then one LLM pass via the Model Gateway (FakeLLM in tests).
7. **Evidence** — each check becomes typed evidence (`method` = check, authority `our_run`, confidence `observed`,
   coverage examined/total, limitations, `params.check_id` = the check id so harness required-check ids resolve too),
   bound to the task as **proof**. Lineage = (task, method): a re-run supersedes the previous result. Result `failed` when
   a critical/high finding exists (any secret), `not_run` when the check could not run — never `passed`. G4/GD then pass or
   fail in `EvaluateGates` (`reviews.evaluateGates` evaluates them on demand). An agent that cannot be reached stores a
   failed run and records **no** evidence.
8. **Findings** — *Apply*: the suggested patch (unified diff of one file against the new side) is applied to the
   reviewed hunks (`applySuggestedPatch`) and stored as a **proposed** revision. A human applying in Supervised mode
   confirms in a dialog (proposal becomes current); proposals by agents wait for a human (`confirmProposal`, humans only);
   an agent in Autonomous mode may self-confirm only for T0–T1. A new revision invalidates approvals (revision-scoped).
   *Reject*: a reason is required; it is written to the Memory Engine through `CodeReviewService.RecordFeedback`
   (`MemoryManager.write`, domain `negative`, subject `review:rule:<rule>`, candidate lifecycle, idempotent per finding).
9. **Traceability** — per change set: the task's acceptance criteria × proof levels P0–P4 (per-AC proof computed by the
   evidence module's bundle), every evidence item bound to each AC, gate statuses; **Security** — latest check per method
   with its evidence id; missing methods are shown as *not run*.

Prompt-injection posture: the diff, title and file names go into an `<untrusted-data-NONCE>` envelope (markers and the
nonce neutralised); the system prompt is the reviewer role prose (`agents/roles/reviewer.md`) + trust rules; the model's
JSON is validated and filtered (files not in the diff dropped, lines outside hunks become file-level, patches must target
the cited file); the model cannot alter deterministic checks and there is no verdict field. Test:
`tests/review/test_review_agent.py::test_prompt_injection_in_the_diff_is_framed_as_data_and_cannot_change_the_result`.

## APIs

tRPC `reviews.*` (console): `list` (status \| active, projectId, taskId, workItemId, needsMyReview), `get` (+ revision),
`diff`, `traceability`, `security`, `createManual`, `ingestHarness`, `ingestPullRequest`, `openThread`, `reply`,
`setThreadStatus`, `decide`, `close`, `runAnalysis`, `applyFinding`, `confirmProposal`, `discardProposal`,
`rejectFinding`, `evaluateGates`.

REST `/v1/reviews` (users; `@AllowService` routes accept the service token as an **agent**, identity `{agent}` in the body):
`GET change-sets`, `POST change-sets`, `POST ingest/harness`, `POST ingest/pull-request`, `GET change-sets/{id}` (`?revision=`),
`GET change-sets/{id}/diff|traceability|security`, `POST change-sets/{id}:analyze|:decide|:close|:evaluate-gates`,
`POST change-sets/{id}/threads`, `POST threads/{id}:reply|:resolve|:reopen`, `POST findings/{id}:apply|:reject`,
`POST change-sets/{id}/proposals/{rev}:confirm|:discard`.

gRPC (AI service, port 50051): `msn.review.v1.CodeReviewService/Review`, `/RecordFeedback`.

Events (hash-chained, same transaction): `review.change_set_created`, `review.revision_added`, `review.thread_opened`,
`review.comment_added`, `review.thread_resolved`, `review.thread_reopened`, `review.decision_recorded`,
`review.change_set_approved`, `review.change_set_closed`, `review.analysis_completed`, `review.analysis_failed`,
`review.finding_apply_proposed`, `review.proposal_confirmed`, `review.proposal_discarded`, `review.finding_rejected`.

## RBAC

viewer/auditor: read. member: ingest, comment, request changes, run the agent, apply/reject findings, confirm proposals,
close. approve: member for T0–T1, approver \| lead \| admin for T2+ (plus the rules above). Service token: agent actions
only (comment, request changes, apply → proposal); never approve, never confirm. The console renders buttons from the
server-computed `permissions`; the service re-checks every write.

## Configuration

Platform: `MSN_REVIEW_AI_ADDR` (default `localhost:50051`), `MSN_REVIEW_TOOL_GATEWAY_ADDR` (`localhost:50081`),
`MSN_REVIEW_DEADLINE_MS` (120000). AI service: `MSN_GUARD_ADDR`, Model Gateway settings (unchanged).

## Tests

- platform: `test/reviews-diff.test.ts` (parser, round trip, patch apply), `test/reviews-rules.test.ts` (tiers, 2-person
  rule, self/agent approval), `test/reviews.int.test.ts` (Postgres: ingest, threads, G4/GD pass→fail→not_run, approvals,
  apply/confirm, reject→memory, PR ingest, traceability, events + chain, RLS for all 9 tables), `test/reviews.api.int.test.ts`
  (gRPC `workspace_diff` → hook → change set + evidence, tRPC RBAC, REST agent, tenant isolation).
- AI: `tests/review/test_review_agent.py` (guard + fallback, SAST, SCA ecosystems + advisory schema, docs, rules, LLM filter,
  prompt injection, feedback → memory, gRPC).
- tool-gateway: `test/github-pulls.test.ts` (fake GitHub HTTP server, paging, NOT_FOUND, gRPC Invoke).
- harness: `internal/loop/workspace_diff_test.go`. console: `test/reviews.test.ts`.

## Known gaps

- SAST is pattern-based (no data flow): the Rust guard has no SAST analyzer yet; moving the rules into the guard is the
  planned home. SCA only sees dependencies declared/locked **in the change** and uses the committed advisory snapshot.
- `docs_links` cannot check targets outside the change set (no repository checkout in the review service).
- Review approval is recorded in the review module (+ `review` evidence); it does not create an Inbox approval package.
