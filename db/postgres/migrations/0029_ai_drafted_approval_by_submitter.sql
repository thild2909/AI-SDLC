-- 0029 approvals of AI-drafted specs / plans may be decided by the work-item submitter.
--   `spec:` / `plan:` approvals are created only by the orchestrator: the content is drafted by the AI (DraftSpec,
--   PlanWork) and `requested_by` records the human who submitted the work item. That human reviewing the AI's draft is a
--   genuine check of AI output, so the DB no longer forbids approver = requested_by for these two actions.
--   The platform still decides WHO may (inbox/self-approval.ts): the submitter only below
--   MSN_SPEC_APPROVAL_INDEPENDENT_FROM (default T3, segregation of duties for high-risk work). Every other approval keeps
--   the hard DB invariant approver <> requested_by.
ALTER TABLE evidence.approvals DROP CONSTRAINT IF EXISTS approvals_check;
ALTER TABLE evidence.approvals ADD CONSTRAINT approvals_approver_not_requester
  CHECK (approver IS NULL OR approver <> requested_by OR action ~ '^(spec|plan):');
