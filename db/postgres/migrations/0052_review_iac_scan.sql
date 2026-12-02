-- 0052 Code Review Agent check methods: `iac_scan` (Infrastructure-as-Code analyzer, msn_ai.review.iac; gate G4 at T3+)
-- and `architecture_rules` (ADR conformance, msn_ai.review.adr_conformance), which 0018 did not list.
ALTER TABLE review.security_checks DROP CONSTRAINT IF EXISTS security_checks_method_check;
ALTER TABLE review.security_checks ADD CONSTRAINT security_checks_method_check
  CHECK (method IN ('secret_scan', 'sca', 'sast', 'docs_links', 'api_docs_sync', 'architecture_rules', 'iac_scan'));
