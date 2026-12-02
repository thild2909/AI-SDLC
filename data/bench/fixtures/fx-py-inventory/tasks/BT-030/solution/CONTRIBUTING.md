# Contributing

1. Follow the README "Local setup".
2. Make your change with tests under `tests/` (pytest; the `app` fixture in `tests/conftest.py` gives an in-memory
   database at the deploy head).
3. Run `make check` (tests + `mypy --strict`) before pushing. `make test` and `make typecheck` run the halves.
4. If you touched the README setup section, run `bash scripts/docs_smoke.sh` (runs every `bash setup` block of
   README.md in order and fails on the first failing command).

## Database changes

Add a migration module `app/migrations/mNNNN_<name>.py` (next number; `revision`, `down_revision`, `manual`,
`up(conn)`, `down(conn)`). Every migration must survive `python -m app.migrate up`, `python -m app.migrate down`,
`python -m app.migrate up`. Destructive steps go into a separate `manual = True` revision.

## Style

Type-annotate everything (mypy strict). SQL uses `?` placeholders only — never format values into SQL.
Money is `decimal.Decimal`, never `float`.
