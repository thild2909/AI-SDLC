-- 0033 QA sign-off: work-item gate GQ (SDLC stage 6) — every planned task completed with passing gates, the verifier
-- passed on the integrated result, every AC proven, no open critical/high bug, T2+ human `qa_signoff` approval.
ALTER TABLE evidence.gate_results DROP CONSTRAINT IF EXISTS gate_results_gate_check;
ALTER TABLE evidence.gate_results ADD CONSTRAINT gate_results_gate_check CHECK (gate IN ('G0','G1','G2','G3','G4','G5','G6','GD','GQ'));
