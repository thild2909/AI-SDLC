-- 0064 Longer skills: Claude plugin skills are often 20–100 KB of Markdown (figma-use ≈ 39 000 characters). The body is a
--   reference injected only when routed, and the context assembler trims references to the token budget, so the
--   stored limit follows the AI service (msn_ai.agents.skills.MAX_BODY_CHARS / marketplace.MAX_BODY = 100 000).
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conrelid::regclass AS tbl, conname FROM pg_constraint
            WHERE contype = 'c' AND conrelid IN ('agents.skills'::regclass, 'agents.marketplace_items'::regclass)
              AND pg_get_constraintdef(oid) ~ 'length\(body\)'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tbl, c.conname);
  END LOOP;
END $$;
ALTER TABLE agents.skills ADD CONSTRAINT skills_body_len CHECK (length(body) <= 100000);
ALTER TABLE agents.marketplace_items ADD CONSTRAINT marketplace_items_body_len CHECK (length(body) <= 100000);
