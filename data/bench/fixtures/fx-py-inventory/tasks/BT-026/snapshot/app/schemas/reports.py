"""Report schemas. Money is serialised as a string with exactly two decimals (see docs/api.md)."""
from __future__ import annotations

from app.vendor.modelkit import BaseModel


class ValuationLineOut(BaseModel):
    sku: str
    name: str
    quantity: int
    value: str


class ValuationOut(BaseModel):
    warehouse: str
    currency: str = "USD"
    lines: list[ValuationLineOut]
    total: str
