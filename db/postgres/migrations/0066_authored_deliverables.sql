-- 0066 Authored deliverable documents (platform deliverables/service.ts saveDocument; console assistant tool
--   save_deliverable_document). Documents the Workspace assistant (or a person) writes for a work item are stored as
--   deliverable sources of kind 'document', data = {step 1..7, target (a catalog deliverable kind or null), name, title,
--   markdown}. A document with a target fills that deliverable of its SDLC step; others are listed in the step as extra
--   documents. Versioned like harness outputs (identical content = same row, new content = next version).
ALTER TABLE work.deliverables DROP CONSTRAINT IF EXISTS deliverables_kind_check;
ALTER TABLE work.deliverables ADD CONSTRAINT deliverables_kind_check CHECK (kind IN ('discovery_brief','spec','plan','prd','design-note','ui-spec',
  'data-model','test-plan','security-report','test-report','review-verdict','change-plan','api-spec','document'));
