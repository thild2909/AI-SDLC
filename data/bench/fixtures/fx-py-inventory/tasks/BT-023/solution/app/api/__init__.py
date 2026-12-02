"""HTTP routes, grouped per module (each module exposes ``ROUTES``)."""
from __future__ import annotations

from app.api import health, items, reports, suppliers, transfers, warehouses
from app.http import Route


def all_routes() -> list[Route]:
    return [*health.ROUTES, *warehouses.ROUTES, *items.ROUTES, *suppliers.ROUTES, *reports.ROUTES, *transfers.ROUTES]
