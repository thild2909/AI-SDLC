# fx-py-inventory

A small inventory service: warehouses, items, stock levels / stock movements, suppliers and a stock valuation
report. Python **3.12+**, standard library only (sqlite3 store, a framework-free request handler with a WSGI
adapter). Development tools: pytest and mypy.

## Local setup

Requirements: Python >= 3.12 on `PATH` as `python` (optionally inside a virtualenv with
`python -m pip install pytest mypy`). Run the following from the repository root:

```bash setup
python -c 'import sys; assert sys.version_info >= (3, 12), sys.version'
cp .env.example .env
python -m app.migrate up
python -m app.seed
python -m app.migrate status
```

`python -m app.migrate up` creates `var/inventory.db` (see `INVENTORY_DB_PATH` in `.env`) and applies every
migration up to the deploy head; `python -m app.seed` inserts demo data and prints a development token.

Start the server with `python -m app.server` (or `make run`) and try:

```bash
curl -s localhost:8000/healthz
curl -s -H "Authorization: Bearer dev-org1-token" "localhost:8000/reports/valuation?warehouse=WH-1"
```

The setup blocks above (fenced as `bash setup`) are executed in order by `bash scripts/docs_smoke.sh`, which
exits non-zero as soon as one command fails — run it after editing this section.

## Tests and type checks

```bash
make check          # python -m pytest -q && python -m mypy app
```

## Layout

- `app/main.py` – `App` (routing, auth, error mapping; also a WSGI callable), `app/http.py` – Request / Response / Route
- `app/api/*` – routes, `app/schemas/*` – request / response models (vendored `app/vendor/modelkit`)
- `app/repositories/*` – SQL, `app/services/*` – domain logic
- `app/migrations/mNNNN_*.py` + `app/migrate.py` – migrations and their runner (see `app/migrations/__init__.py`)
- `docs/api.md` – API conventions
