# fx-py-inventory

A small inventory service: warehouses, items, stock levels / stock movements, suppliers and a stock valuation
report. Runs on Python 3.9 or newer.

## Local setup

Install the dependencies and prepare the database:

```bash
pip install -r requirements.txt
cp .env.sample .env
python manage.py migrate
python -m app.seed
```

Start the server with `python -m app.server` (or `make run`) and try:

```bash
curl -s localhost:8000/healthz
curl -s -H "Authorization: Bearer dev-org1-token" "localhost:8000/reports/valuation?warehouse=WH-1"
```

## Tests

```bash
make test
```

## Layout

- `app/main.py` – `App` (routing, auth, error mapping; also a WSGI callable), `app/http.py` – Request / Response / Route
- `app/api/*` – routes, `app/schemas/*` – request / response models (vendored `app/vendor/modelkit`)
- `app/repositories/*` – SQL, `app/services/*` – domain logic
- `app/migrations/mNNNN_*.py` – migrations
- `docs/api.md` – API conventions
