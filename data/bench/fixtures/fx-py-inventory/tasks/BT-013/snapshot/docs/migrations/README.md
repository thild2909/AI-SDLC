# Migration runbooks

Production runs several app versions at once during a rolling deploy, so every schema change must be compatible
with the previous app version (expand → migrate data → contract). Each non-trivial change gets a runbook in this
folder: `YYYY-<table>-<change>.md` with the run order, verification queries and the rollback.

Runner reference: `python -m app.migrate status|up|down [--to REV] [--db PATH]` (see `app/migrations/__init__.py`).
A plain `up` stops before the first `manual = True` revision; destructive steps are applied explicitly with
`up --to <revision>` once verified.
