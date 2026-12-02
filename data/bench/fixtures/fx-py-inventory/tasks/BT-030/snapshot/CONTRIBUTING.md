# Contributing

1. Follow the README "Local setup".
2. Make your change with tests under `tests/unit/` (pytest).
3. Run `make lint` before pushing.

## Database changes

Add a migration with `python manage.py makemigrations` and apply it with `python manage.py migrate`.

## Style

Type-annotate everything. SQL uses `?` placeholders only — never format values into SQL.
Money is `decimal.Decimal`, never `float`.
