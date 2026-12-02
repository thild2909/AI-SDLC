# 2026: split suppliers.contact_name into contact_first_name / contact_last_name

Expand / contract, compatible with rolling deploys (old and new app versions run side by side).

| Step | What | Revision / command | Old app OK? |
|---|---|---|---|
| 1. expand | add nullable `contact_first_name`, `contact_last_name` (schema-only, instant) | `0003` — `python -m app.migrate up` | yes (ignores new columns) |
| 2. deploy | app version that dual-writes contact_name + split columns | rolling deploy | yes |
| 3. backfill | batched job, 10k rows / batch, commit + sleep per batch, resumable | `python -m app.jobs.backfill_contact_names --batch-size 10000 --sleep 0.1` | yes |
| 4. verify | queries below | – | – |
| 5. deploy | app version that reads the split columns only | rolling deploy | – |
| 6. contract | drop `contact_name` (manual revision, never part of a plain `up`) | `0004` — `python -m app.migrate up --to 0004` | **no** – only after step 5 is everywhere |

Split rule: trim, split on the last space, trim both parts; a single token is a first name with last name `''`.

## Verification (before step 5 / 6)

```sql
-- must be 0
SELECT count(*) FROM suppliers WHERE contact_first_name IS NULL;
-- must be 0: rows changed by an old app version after their backfill (re-run the job, then re-check)
SELECT count(*) FROM suppliers
 WHERE trim(contact_first_name || ' ' || contact_last_name) <> trim(contact_name)
   AND instr(trim(contact_name), '  ') = 0;
-- row count / id checksum unchanged by the backfill
SELECT count(*), sum(id) FROM suppliers;
```

Re-running the backfill is safe: progress is kept in `job_progress` (last processed id) and rows that already have
a first name are skipped. If old app versions are still writing, run it once more right before step 5.

## Rollback

- During steps 1–4: `python -m app.migrate down --to 0002` drops the new columns (contact_name was never touched);
  roll the app back first if the dual-writing version is deployed (it writes the new columns).
- After step 6: `python -m app.migrate down --to 0003` re-adds `contact_name` and rebuilds it from
  `contact_first_name || ' ' || contact_last_name`; redeploy the previous app version afterwards.
