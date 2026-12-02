PYTHON ?= python

.PHONY: check test typecheck migrate seed run

check: test typecheck

test:
	$(PYTHON) -m pytest -q

typecheck:
	$(PYTHON) -m mypy app

migrate:
	$(PYTHON) -m app.migrate up

seed:
	$(PYTHON) -m app.seed

run:
	$(PYTHON) -m app.server
