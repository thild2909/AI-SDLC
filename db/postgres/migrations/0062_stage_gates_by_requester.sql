-- 0062 SDLC stage gates are approved by the requester (orchestrator wil-stage-gates).
--   Every SDLC stage ends with an approval of its AI-produced deliverables by the person who asked for the work item:
--   spec (requirements), plan (planning), design_review (architecture / UI-UX), development_review (implementation),
--   qa_signoff (testing), release (deployment), discovery_signoff. Like spec / plan since 0029, the DB allows
--   approver = requested_by for these actions; the platform still decides WHO may (inbox/self-approval.ts: segregation
--   of duties from MSN_SPEC_APPROVAL_INDEPENDENT_FROM, default T3; two distinct approvers for SE4 / two-person).
ALTER TABLE evidence.approvals DROP CONSTRAINT IF EXISTS approvals_approver_not_requester;
ALTER TABLE evidence.approvals ADD CONSTRAINT approvals_approver_not_requester
  CHECK (approver IS NULL OR approver <> requested_by
         OR action ~ '^(spec|plan|design_review|development_review|qa_signoff|release|discovery_signoff):');
