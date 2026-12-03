# Module: Code & Reviews

Console route `/reviews`. A **change set** is a reviewable unit (a diff with revisions) linked to a task / work item.
Humans and agents discuss it in inline threads, the **Code Review Agent** produces structured findings, humans
approve under risk-tier rules, and the review service is the **producer of the security and docs evidence** that task
gates **G4** (`sast`, `sca`, `secret_scan`; plus `iac_scan` from T3) and **GD** (`docs_links`, `api_docs_sync`) need — before this module nothing
produced them, so T2+ tasks could never reach done.

## Layers

| Layer | Where | What |
|---|---|---|
| Harness (Go) | `services/execution-plane/harness-runner/internal/loop/controller.go` | at completion records `workspace_diff` evidence: the task workspace `git diff` (capped at 4 MiB on whole-file boundaries) |
| Platform (TS) | `services/control-plane/platform/src/reviews/` | change sets, revisions, server-side diff parsing, threads, decisions + approval rules, agent runs, findings apply/reject, evidence recording, REST + tRPC |
| Platform gRPC | `src/grpc/server.ts` (`EvidenceService.Record`) | `workspace_diff` harness envelope → diff stored as a CAS artifact (`text/x-diff`), evidence bound to the task (supporting) |
| Tool Gateway (TS) | `src/connectors/github/operations.ts`, `src/tools/catalog.ts` | `github.pr_get` (`pr.get`, pulls.get) and `github.pr_files` (`pr.files`, paged pulls.listFiles) — SE0 reads, untrusted output; system-only result PR tools `github.result_pr`, `github.pr_reviews`, `github.pr_checks`, `github.pr_merge` |
| AI (Python) | `services/intelligence/ai/src/msn_ai/review/` | Code Review Agent: guard `ParseDiff` / `ScanSecrets`, rule checks, SCA, SAST, IaC scan (`iac.py`: Terraform, Kubernetes/Helm, Dockerfile, compose, GitHub Actions, CloudFormation; Checkov / tfsec / trivy merged when on PATH), docs checks, one LLM pass; review feedback → Memory Engine |
| Contract | `api/proto/msn/review/v1/review.proto` | `CodeReviewService.Review`, `CodeReviewService.RecordFeedback` |
| Data | `data/advisories/<ID>.json` + `data/schema/advisory.schema.json` | offline advisory list (OSV-like), schema generated from the `Advisory` Pydantic model |
| DB | `db/postgres/migrations/0018_reviews.sql` (schema `review`), `0052_review_iac_scan.sql` (check methods `iac_scan`, `architecture_rules`) | see below |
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

### Result pull request (SDLC stage 5: Development → Pull Request)

After the orchestrator integrates a work item's task results (harness `PublishResult`, branch `refs/heads/wi/<id>` of
the work item's integration repository), the result can be pushed to the project's remote and turned into a pull
request against the default branch. Every step is **opt-in and best effort**: anything not configured is recorded as
skipped and never blocks the lifecycle (dev stacks have no remote).

1. **Push (harness)** — with `MSN_HARNESS_RESULT_PUSH=true`, a published result whose integration repository was cloned
   from `repo_ref` (`MSN_HARNESS_SCM_CHECKOUT`) is force-pushed to `origin` as `refs/heads/<prefix><work item>`
   (`MSN_HARNESS_RESULT_BRANCH_PREFIX`, default `msn/wi-`, must start with `msn/`). Authentication is git's own
   (credential helpers / environment of the runner host; `GIT_TERMINAL_PROMPT=0`) — no GitHub token in the harness.
   `PublishResultResponse` reports `pushed_branch`, `push_remote` (credentials stripped), `default_branch` (HEAD of the
   clone), `push_error` or `push_skipped_reason`; a failed push leaves `published=true`. The branch belongs to the
   platform: re-publishing after a re-plan moves it to the new result, pushing the same head again is a no-op.
2. **Pull request (orchestrator → platform → Tool Gateway)** — workflow version `wil-pull-request`: when a branch was
   pushed, the `OpenPullRequest` activity calls platform `WorkService.OpenResultPullRequest`, which derives `owner/repo`
   from the remote (github.com or `github.<corp>` hosts only) and invokes the gateway capability `pr.publish_result`
   (tool `github.result_pr`) as principal `system:platform` with task id `wi:<id>`. GitHub credentials stay in the gateway.
   - **Ownership / safety**: `github.result_pr` is a `callers: 'system'` tool — refused (PERMISSION_DENIED) for any
     principal other than `system:<service>` (the harness always sends `agent:<role>:<run>`), never listed in an agent
     catalog; its head must be an `msn/…` branch. The agent tool `github.pr_open` and its ownership guard (only a branch
     the same task created) are unchanged. No ownership record is written, so the ownership GC never closes the PR.
   - **Idempotent**: lookup-or-create — an open PR from `<owner>:<branch>` is reused (`created=false`); a concurrent
     duplicate (GitHub 422) resolves to the existing PR. One PR per work item.
   - **Policy**: SE2 — a policy `ask` (APPROVAL_REQUIRED), POLICY_DENY, GitHub not configured, a non-GitHub remote or an
     unreachable gateway come back as `opened=false` + `skipped_reason`.
3. **Recording** — the platform sets the PR URL on the result change set (`harness` / `wi:<id>`) and emits
   `work_item.pull_request_opened` (`number`, `url`, `repo`, `created`) or `work_item.pull_request_skipped` (`reason`).
   The workflow keeps `{number, url, state, repo}` and adds `pushed_branch`, `remote`, `pull_request` (or
   `pull_request_skipped` / `push_error`) to the `result` of the release approval package. Workflow events:
   `work_item.result_push_failed`, `work_item.pull_request_failed` (activity error). The console Result section shows
   **Pull request #N** linking to GitHub.

### Human approval before merge + CI evidence (SDLC stage 5/7)

The result pull request is no longer left open: GQ waits for its human approvals and CI, and the lifecycle merges it
after the release approval.

1. **PR approvals + CI as work-item evidence** — `ReviewService.refreshResultPullRequest` (PR from the result change
   set's URL) calls the gateway as `system:platform` (task id `wi:<id>`):
   - `pr.reviews` (`github.pr_reviews`): PR state + the latest APPROVED / CHANGES_REQUESTED / DISMISSED review per human
     reviewer (bots and the PR author never count; COMMENTED does not reset a verdict). An approval counts only on the
     **current head** (an older head's approval is listed as stale). Human approvals of the result change set's current
     revision in the console count too (same person once, `principalKey`).
   - `pr.checks` (`github.pr_checks`): every check run + commit status of the head, aggregated `passed | failed |
     pending | none` (none = no CI configured).

   Both are recorded as evidence bound to the **work item** with role `supporting` (never proving, so they cannot make
   G1/G6 stale): method `pr_review` (authority human_review) and `ci_checks` (authority ci, result passed / failed /
   blocked = pending / skipped = none / not_run = GitHub unreachable). Lineage = (work item, method, `owner/repo#n`); the
   facts live in `links` (`approver:…`, `check:<state>:<name>:<url>`, `head:…`, `fetched_at:…`,
   `src/evidence/pr-evidence.ts`), so an unchanged observation records nothing and a changed one is a new version.
   `EvidenceService.EvaluateGates` refreshes them first whenever GQ of a work item is evaluated (late binding
   `resultPullRequests.refresh`, best effort).
2. **GQ** (`buildQaReport`, report part `pullRequest`): no result PR ⇒ `applicable: false` + reason, never blocking.
   Otherwise: **T2+** needs ≥ the tier's `minReviewers` (T2: 2, T3/T4: 3) human approvals on the head — fewer ⇒
   `BLOCK pull request approvals missing: n/m on #N`; any tier: changes requested ⇒ `FAIL`; CI failed ⇒ `FAIL CI failed
   on <sha>`, pending ⇒ `BLOCK CI pending on <sha>`, unreadable ⇒ `BLOCK CI status unavailable`, none ⇒ not configured
   (not blocking). A merged PR needs nothing more. Workflow version **`wil-qa-pr-wait`**: when the only blockers are
   these waiting ones (± the QA sign-off), the orchestrator re-evaluates GQ every `QAPollInterval` (5 min) for at most
   `ApprovalTimeout` (event `work_item.qa_waiting`) instead of escalating; then the usual QA escalation.
3. **Merge gate** — workflow version **`wil-merge-result`**: after the release approval is granted (human or by rule)
   and before `releasing`, activity `MergeResult` → `WorkService.MergeResultPullRequest` → `ReviewService.
   mergeResultPullRequest`: refresh, then refuse (in-band `merged=false`, `conflict`, `reason`) unless the PR is open,
   its head is still the integrated result the approval covered, the tier's approvals are there, nobody requests changes
   and CI is neither failing nor pending; then gateway `pr.merge_result` (`github.pr_merge`, system-only, SE2 — the
   release approval is the human approval; it re-checks the same conditions and refuses with CONFLICT; GitHub 405/409
   ⇒ CONFLICT). Merge method `squash` by default (`Options.MergeMethod`, else `MSN_RESULT_MERGE_METHOD`). Idempotent:
   an already merged PR ⇒ `merged=true, already_merged=true`.
   - merged ⇒ `result_merge` evidence (merge commit, time, method), result change set → `merged`, event
     `work_item.result_merged`; the workflow adds `merged: {sha, at, method}` to `resultSummary` and the
     `work_item.done` event.
   - refused / failed ⇒ event `work_item.result_merge_failed`, escalation with **retry | cancel | rework** (retry merges
     again; rework = `awaiting_approval → in_progress (changes_requested)`, run ends `changes_requested` for a rework
     run; cancel ⇒ cancelled).
   - no PR (nothing pushed, not configured, PR skipped) or no gateway ⇒ skipped, event `work_item.result_merge_skipped`
     with the reason (dev stacks).
4. **Console** — the Result section shows, under *Pull request #N*, the approvals (n of m, who, stale), CI (passed /
   running / failed checks) and the merge state, from the QA report's `pullRequest` part (`result-shared.ts`
   `prGateLines`).

## APIs

tRPC `reviews.*` (console): `list` (status \| active, projectId, taskId, workItemId, needsMyReview), `get` (+ revision),
`diff`, `traceability`, `security`, `createManual`, `ingestHarness`, `ingestPullRequest`, `openThread`, `reply`,
`setThreadStatus`, `decide`, `close`, `runAnalysis`, `applyFinding`, `confirmProposal`, `discardProposal`,
`rejectFinding`, `evaluateGates`, `codeTree` (id, path, ref?, revision?), `codeFile` (id, path, ref?, revision?).

Code browser (console `/reviews` → project cards → `/reviews/projects/[projectId]`, `src/reviews/code.ts`): `codeTree`
lists a repository folder and `codeFile` returns a whole file through the Tool Gateway `repo.read` (reviewer role;
GitHub credentials stay in the gateway). The repository is the PR's `owner/repo` for `github_pr` change sets, else the
project's first connected GitHub repository (`core.repositories`). Refs are tried head commit → base commit → default
branch. Added / deleted files come from the diff; a modified file is read at the head only when it matches the diff's
new side, else rebuilt from the base with the hunks applied (refused, with a reason, when they do not apply). No
connected repository / gateway ⇒ `available: false` + reason, and the console shows only the change set's files.

Live preview (console code browser → Preview, `src/reviews/live-preview.ts` + `services/execution-plane/preview-runner`):
tRPC `preview` (state + signed access link when ready + the project's staging URL), `previewLogs`, `startPreview` /
`stopPreview` (member+; events `review.preview_started` / `review.preview_stopped`). The runner builds the change
set's head commit — agent change sets from the work item's harness integration repository, PR change sets from the
public GitHub repository; pasted diffs cannot run — in a sandbox container and serves it on `<id>.MSN_PREVIEW_DOMAIN`
behind an HMAC-signed link → host-only cookie. Setup and limits: `deploy/vps/README.md` "Live previews".

Path addresses (`MSN_PREVIEW_BASE_URL`, e.g. `https://sdlc.mindsupernova.dev/project`): a preview is served at
`<base>/<project name slug>/` on the console host — no DNS or certificate setup. The console forwards `/project/*` to the
runner proxy (`MSN_PREVIEW_PROXY_URL`, `apps/console/lib/preview-route.ts`); the proxy checks the signed link
(`slug:<slug>:<tenant>` → cookie `__msn_pv_<slug>`), strips the prefix and puts it back into HTML attributes and
redirects. The app's own absolute requests (`fetch('/api/x')`) carry the preview as Referer and are routed to it too.
A project keeps its slug across commits (the latest started preview is shown); another project with the same name gets
a short suffix. Trade-off: the preview shares the console's origin, so it is less isolated than a subdomain — console
cookies are stripped before the app sees a request, but code running in the preview page could call the console API as
the viewer. WebSockets (dev-server HMR) are not forwarded on path addresses.

SDLC step 5 preview gate (orchestrator `wil-preview-gate`, `internal/workflows/preview.go`): after the work item result
is published, the lifecycle calls `WorkService.PrepareResultPreview` (→ `ReviewService.prepareResultPreview`) and waits
until the result head runs or fails, before the development review. A failed build / start re-plans at stage 5 with the
runner's error and log tail (up to 3 automatic rounds, then an escalation fix | continue | cancel); work that builds no
code and platforms without a runner are not gated. The development review package carries `result.preview`. The
Workspace deliverables pane shows a Preview button from step 5 on (tRPC `reviews.workItemPreview` → the `wi:<id>`
change set): it opens the running app in a new tab, or starts a stopped one and opens it when it runs. Feedback on the
app in the chat becomes the development review's change request (agents fix → rebuild → new preview → asked again).

REST `/v1/reviews` (users; `@AllowService` routes accept the service token as an **agent**, identity `{agent}` in the body):
`GET change-sets`, `POST change-sets`, `POST ingest/harness`, `POST ingest/pull-request`, `GET change-sets/{id}` (`?revision=`),
`GET change-sets/{id}/diff|traceability|security`, `POST change-sets/{id}:analyze|:decide|:close|:evaluate-gates`,
`POST change-sets/{id}/threads`, `POST threads/{id}:reply|:resolve|:reopen`, `POST findings/{id}:apply|:reject`,
`POST change-sets/{id}/proposals/{rev}:confirm|:discard`.

gRPC (AI service, port 50051): `msn.review.v1.CodeReviewService/Review`, `/RecordFeedback`.

Events (hash-chained, same transaction): `review.change_set_created`, `review.revision_added`, `review.thread_opened`,
`review.comment_added`, `review.thread_resolved`, `review.thread_reopened`, `review.decision_recorded`,
`review.change_set_approved`, `review.change_set_closed`, `review.analysis_completed`, `review.analysis_failed`,
`review.finding_apply_proposed`, `review.proposal_confirmed`, `review.proposal_discarded`, `review.finding_rejected`;
result PR: `work_item.pull_request_opened|skipped`, `work_item.result_merged`, `work_item.result_merge_failed` (platform),
`work_item.result_merge_skipped`, `work_item.qa_waiting` (workflow).

gRPC `msn.platform.v1.WorkService/OpenResultPullRequest`, `/MergeResultPullRequest` (orchestrator).

## RBAC

viewer/auditor: read. member: ingest, comment, request changes, run the agent, apply/reject findings, confirm proposals,
close. approve: member for T0–T1, approver \| lead \| admin for T2+ (plus the rules above). Service token: agent actions
only (comment, request changes, apply → proposal); never approve, never confirm. The console renders buttons from the
server-computed `permissions`; the service re-checks every write.

## Configuration

Platform: `MSN_REVIEW_AI_ADDR` (default `localhost:50051`), `MSN_REVIEW_TOOL_GATEWAY_ADDR` (`localhost:50081`, also used
for the result pull request), `MSN_REVIEW_DEADLINE_MS` (120000), `MSN_RESULT_MERGE_METHOD` (`squash` | `merge` | `rebase`,
default squash; the workflow's `Options.MergeMethod` wins). AI service: `MSN_GUARD_ADDR`, Model Gateway settings
(unchanged). Harness (result PR): `MSN_HARNESS_RESULT_PUSH` (default `false`), `MSN_HARNESS_RESULT_BRANCH_PREFIX`
(`msn/wi-`), requires `MSN_HARNESS_SCM_CHECKOUT`. Tool Gateway: the GitHub App settings (`MSN_GITHUB_APP_ID`, …).

## Tests

- platform: `test/reviews-diff.test.ts` (parser, round trip, patch apply), `test/reviews-rules.test.ts` (tiers, 2-person
  rule, self/agent approval), `test/reviews.int.test.ts` (Postgres: ingest, threads, G4/GD pass→fail→not_run, approvals,
  apply/confirm, reject→memory, PR ingest, traceability, events + chain, RLS for all 9 tables), `test/reviews.api.int.test.ts`
  (gRPC `workspace_diff` → hook → change set + evidence, tRPC RBAC, REST agent, tenant isolation).
- AI: `tests/review/test_review_agent.py` (guard + fallback, SAST, SCA ecosystems + advisory schema, docs, rules, LLM filter,
  prompt injection, feedback → memory, gRPC).
- tool-gateway: `test/github-pulls.test.ts` (fake GitHub HTTP server, paging, NOT_FOUND, gRPC Invoke),
  `test/github-result-pr.test.ts` (system-only result PR: lookup-or-create, 422 race, agents refused, policy ask),
  `test/github-pr-merge.test.ts` (reviews on the head only, CI aggregation, merge refusals without a PUT, idempotent merge,
  405 ⇒ CONFLICT, agents refused).
- merge gate: orchestrator `internal/workflows/merge_test.go` (merge after the release approval, skip, refused → retry,
  rework, cancel, GQ wait bounded), `internal/activities/results_test.go`; platform `test/qa-report.test.ts` (GQ PR part),
  `test/result-pr.test.ts` (evidence codec, gateway helpers, gRPC MergeResultPullRequest, GQ refresh),
  `test/reviews.int.test.ts` (refresh → evidence, refusals, merge, idempotency, events); console `test/work-result.test.ts`.
- result PR: harness `internal/service/push_test.go`, platform `test/result-pr.test.ts` + `reviews.int.test.ts`,
  orchestrator `internal/workflows/pull_request_test.go` + `internal/activities/results_test.go`.
- harness: `internal/loop/workspace_diff_test.go`. console: `test/reviews.test.ts`.

## Known gaps

- SAST is pattern-based (no data flow): the Rust guard has no SAST analyzer yet; moving the rules into the guard is the
  planned home. SCA only sees dependencies declared/locked **in the change** and uses the committed advisory snapshot.
- `docs_links` cannot check targets outside the change set (no repository checkout in the review service).
- Review approval is recorded in the review module (+ `review` evidence); it does not create an Inbox approval package.
- PR approvals are not tied to platform identities: a GitHub login and a console user with the same name count once,
  different names twice. Branch protection rules on GitHub are not read; a protected branch that refuses the merge
  surfaces as a merge failure (escalation). The release approval package shows the PR, not its live approvals / CI
  (the console Result section does).
