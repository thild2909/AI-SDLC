"""HTTP routes, grouped per module (each module exposes ``ROUTES``)."""
from __future__ import annotations

from app.api import exports, health, items, reports, suppliers, warehouses
from app.http import Route


def all_routes() -> list[Route]:
    return [*health.ROUTES, *warehouses.ROUTES, *items.ROUTES, *suppliers.ROUTES, *reports.ROUTES, *exports.ROUTES]
